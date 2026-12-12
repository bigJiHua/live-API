const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto');
const RUNTIME = path.resolve(__dirname, '../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/runtime');
if (process.platform === 'win32' && !/^d:/i.test(RUNTIME)) throw new Error('Regen group tests require D drive');
fs.mkdirSync(RUNTIME, { recursive: true });
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = RUNTIME;
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw Error('Live database forbidden'); }) }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw Error('Live database forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw Error('Provider forbidden'); }) }));
const { createConversationStore } = require('../../src/modules/ai/service/conversation/conversations');
const NOW = Date.parse('2026-11-19T06:00:00Z'), USER = 'regen-owner', CONVERSATION = randomUUID();
const clone = value => JSON.parse(JSON.stringify(value));

const TURN = randomUUID();
const userRow = id => ({ id, user_id: USER, conversation_id: CONVERSATION, role: 'user',
  content: '本月支出多少', draft_id: null, created_at: NOW - 2000, meta: { sentAt: NOW - 2000, requestId: randomUUID(), turnId: TURN } });
const assistantRow = (id, content, regeneratedOf) => ({ id, user_id: USER, conversation_id: CONVERSATION,
  role: 'assistant', content, draft_id: null, created_at: NOW - 1000,
  meta: { requestId: randomUUID(), sentAt: NOW - 1000, turnId: TURN, ...(regeneratedOf ? { regeneratedOf } : {}) } });

function storeFor(rows, existingIds = []) {
  const inserts = [];
  const execute = jest.fn(async (sql, params) => {
    // loadHistory（历史上下文投影，经 store.open）与 messages（恢复契约，mapMessageRow）按字段序区分。
    if (sql.startsWith('SELECT id, role, content, meta')) return [[...rows].reverse().map(clone)];
    if (sql.startsWith('SELECT id, role, content, draft_id')) return [[...rows].sort((a, b) => a.id - b.id).map(clone)];
    if (sql.startsWith('SELECT id, latest_draft_id')) return [[{ id: CONVERSATION, latest_draft_id: null }]];
    if (sql.startsWith('SELECT id FROM ai_conversation')) return [[{ id: CONVERSATION }]];
    if (sql.startsWith('SELECT id FROM ai_message')) {
      const target = Number(params[0]);
      return [rows.filter(row => row.id === target).map(row => ({ id: row.id }))
        .concat(existingIds.includes(target) ? [{ id: target }] : [])];
    }
    if (sql.startsWith('INSERT INTO ai_message')) { inserts.push({ sql, params }); return []; }
    if (sql.startsWith('UPDATE ai_conversation')) return [];
    throw Error('Unsupported regen SQL: ' + sql);
  });
  return { execute, inserts, store: createConversationStore({ executor: { execute }, now: () => NOW }) };
}

test('regen chain collapses: superseded rows leave the history projection, only the latest stays', async () => {
  const rows = [userRow(1), assistantRow(2, '旧答案'), userRow(3), assistantRow(4, '新答案', 2)];
  const { store } = storeFor(rows);
  const { history } = await store.open(USER, CONVERSATION, {});
  const assistants = history.filter(item => item.role === 'assistant');
  expect(assistants).toHaveLength(1);
  expect(assistants[0].content).toBe('新答案');
  expect(assistants[0].sourceUserMessageId).toBe(1);
});

test('chained regen converges to the tail of the chain', async () => {
  const rows = [userRow(1), assistantRow(2, 'v1'), userRow(3), assistantRow(4, 'v2', 2), userRow(5), assistantRow(6, 'v3', 4)];
  const { store } = storeFor(rows);
  const { history } = await store.open(USER, CONVERSATION, {});
  expect(history.filter(item => item.role === 'assistant').map(item => item.content)).toEqual(['v3']);
});

test('turns without regen keep their projection behavior', async () => {
  const rows = [userRow(1), assistantRow(2, '唯一答案'), userRow(3), assistantRow(4, '另一问的答案')];
  const { store } = storeFor(rows);
  const { history } = await store.open(USER, CONVERSATION, {});
  expect(history.filter(item => item.role === 'assistant').map(item => item.content)).toEqual(['唯一答案', '另一问的答案']);
});

test('message restore contract passes regeneratedOf through for grouped rows only', async () => {
  const rows = [assistantRow(2, '旧答案'), assistantRow(4, '新答案', 2)];
  const { store } = storeFor(rows);
  const restored = await store.messages(USER, CONVERSATION);
  const grouped = restored.find(item => item.messageId === 4);
  const plain = restored.find(item => item.messageId === 2);
  expect(grouped.regeneratedOf).toBe(2);
  expect(plain).not.toHaveProperty('regeneratedOf');
});

test('append rejects a regeneratedOf pointing outside the conversation and stores no marker', async () => {
  const { store, inserts } = storeFor([assistantRow(2, '旧答案')], []);
  await store.append(USER, CONVERSATION, { message: '问', answer: '答', requestId: randomUUID(), regeneratedOf: 99 });
  const assistantInsert = inserts.find(item => item.sql.includes("'assistant'"));
  const meta = JSON.parse(assistantInsert.params[4]);
  expect(meta).not.toHaveProperty('regeneratedOf');
});

test('append accepts a valid regeneratedOf within the conversation', async () => {
  const { store, inserts } = storeFor([assistantRow(2, '旧答案')]);
  await store.append(USER, CONVERSATION, { message: '问', answer: '新答', requestId: randomUUID(), regeneratedOf: '2' });
  const assistantInsert = inserts.find(item => item.sql.includes("'assistant'"));
  const meta = JSON.parse(assistantInsert.params[4]);
  expect(meta.regeneratedOf).toBe(2);
});