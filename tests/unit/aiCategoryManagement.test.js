// Isolated transactional SQL adapter for category-management AI proposals.
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }), getConnection: jest.fn() }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('MySQL forbidden'); }) }));
jest.mock('axios', () => ({ post: jest.fn(() => { throw new Error('AI forbidden'); }) }));
const { normalizeBusinessFields, createAiBusinessActions, CATEGORY_TYPES, CATEGORY_RESERVED_NAMES, VIRTUAL_BANK_IDS } = require('../../src/common/services/aiBusinessActions');
const { createBusinessProposalStore } = require('../../src/modules/ai/service/business/businessProposals');
const { CATEGORY_TYPES: READ_TYPES } = require('../../src/modules/ai/service/query/datasetCapabilities');
const { assertV3ProposalIntent } = require('../../src/modules/ai/service/business/businessIntent');
const NOW = Date.parse('2026-11-17T04:00:00Z'), USER = 'owner';

function categoryFields(type = 'expense', name = '餐饮', remark = '吃饭') { return { categoryType: type, name, remark }; }

function fixture({ existing = [] } = {}) {
  let state = { proposals: {}, categories: {}, records: [] };
  for (const row of existing) state.categories[row.id] = { is_deleted: 0, ...row };
  let clock = NOW, tail = Promise.resolve();
  const operations = [];
  function sql(target, query, params = [], inTx = false) {
    operations.push({ query, params, inTx });
    if (query.includes('COUNT(*) AS n FROM ai_business_proposal')) {
      const [user,conversation,expiry] = params;
      const n = Object.values(target.proposals).filter(row => row.user_id === user && row.conversation_id === conversation && row.kind === 'category.create' && ['pending','reviewed','committed'].includes(row.status) && row.expires_at > expiry).length;
      return [[{ n }]];
    }
    if (query.includes('FROM ai_business_proposal')) return [[...Object.values(target.proposals)].filter(row => row.id === params[0] && row.user_id === params[1]).map(row => structuredClone(row))];
    if (query.startsWith('INSERT INTO ai_business_proposal')) {
      const [id,user_id,kind,payload,source,conversation_id,preview_id,expires_at,target_snapshot] = params;
      target.proposals[id] = { id,user_id,kind,payload,source,conversation_id,preview_id,expires_at,target_snapshot,status: 'pending',version: 1,receipt: null };
      return [{ affectedRows: 1 }];
    }
    if (query.startsWith('UPDATE ai_business_proposal')) {
      const [id,owner,version,expiry] = params.slice(-4), row = target.proposals[id];
      if (!row || row.user_id !== owner || row.version !== version || row.expires_at <= expiry) return [{ affectedRows: 0 }];
      if (query.includes("SET status='committed'")) { row.status = 'committed'; row.receipt = params[0]; }
      else row.status = params[0];
      row.version++; return [{ affectedRows: 1 }];
    }
    if (query.includes('FROM ai_conversation')) return [params[1] === USER ? [{ id: params[0] }] : []];
    if (query.includes('FROM user_info')) return [params[0] === USER ? [{ id: USER }] : []];
    if (query.includes('FROM bus_category WHERE id=?')) {
      const row = target.categories[params[0]];
      return [row && row.user_id === USER && !Number(row.is_deleted) ? [structuredClone(row)] : []];
    }
    if (query.includes('SELECT id FROM bus_category WHERE user_id=? AND type=? AND name=?')) {
      const [user,type,name] = params;
      return [Object.values(target.categories).filter(row => row.user_id === user && row.type === type && row.name === name && !Number(row.is_deleted)).map(row => ({ id: row.id }))];
    }
    if (query.includes('SELECT MAX(sort) AS maxSort FROM bus_category')) {
      const [user,type] = params;
      return [[{ maxSort: Math.max(0, ...Object.values(target.categories).filter(row => row.user_id === user && row.type === type && !Number(row.is_deleted)).map(row => Number(row.sort) || 0)) }]];
    }
    if (query.startsWith('INSERT INTO bus_category')) {
      if (!inTx) throw new Error('Business write outside transaction');
      const [id,user,name,type,sort,remark] = params;
      target.categories[id] = { id, user_id: user, name, type, sort, remark, is_deleted: 0 };
      target.records.push({ query, params }); return [{ affectedRows: 1 }];
    }
    if (query.startsWith('UPDATE bus_category SET remark')) {
      if (!inTx) throw new Error('Business write outside transaction');
      const row = target.categories[params[1]];
      if (!row || row.user_id !== params[2] || Number(row.is_deleted)) return [{ affectedRows: 0 }];
      row.remark = params[0]; target.records.push({ query, params }); return [{ affectedRows: 1 }];
    }
    throw new Error('Unhandled isolated SQL: ' + query);
  }
  const executor = { execute: jest.fn(async (q,p) => sql(state,q,p)), getConnection: jest.fn(async () => {
    const conn = { beginTransaction: jest.fn(async () => {}), execute: jest.fn(async (q,p) => sql(state,q,p,true)),
      commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}), release: jest.fn() };
    return conn;
  }) };
  const actions = createAiBusinessActions({ now: () => clock });
  const store = createBusinessProposalStore({ executor, now: () => clock, actions });
  return { store, actions, executor, operations, state: () => state, advance: ms => { clock += ms; } };
}
async function reviewed(f, kind, fields, conversationId) {
  const proposal = await f.store.create(USER, { kind, fields, conversationId });
  await f.store.act(USER, proposal.id, proposal.version, 'review');
  return f.store.get(USER, proposal.id);
}

test('category enums and cross-module single source agree; reserved/virtual names exported', () => {
  expect([...CATEGORY_TYPES]).toEqual(['income', 'expense', 'asset', 'fixed', 'bank']);
  expect([...READ_TYPES]).toEqual([...CATEGORY_TYPES]);
  expect(CATEGORY_RESERVED_NAMES.has('转账')).toBe(true);
  expect(VIRTUAL_BANK_IDS.has('xxxx')).toBe(true);
});

test('normalize: create allows only categoryType/name/remark; edit allows only targetRef→targetId + remark', () => {
  expect(normalizeBusinessFields('category.create', categoryFields())).toMatchObject({ fields: { categoryType: 'expense', name: '餐饮', remark: '吃饭' }, missingFields: [] });
  expect(() => normalizeBusinessFields('category.create', { ...categoryFields(), iconUrl: 'x' })).toThrow('未开放');
  expect(() => normalizeBusinessFields('category.create', { ...categoryFields(), sort: 1 })).toThrow('未开放');
  expect(() => normalizeBusinessFields('category.update', { targetId: 'c-1', name: '改名' })).toThrow('未开放');
  expect(normalizeBusinessFields('category.update', { targetId: 'c-1', remark: '' })).toMatchObject({ fields: { targetId: 'c-1', remark: '' }, missingFields: [] });
});

test('normalize: reserved names, virtual bank ids and out-of-enum types are rejected', () => {
  for (const name of ['转账', '还款', '信用卡还款', 'xxxx', 'yyyy'])
    expect(() => normalizeBusinessFields('category.create', categoryFields('expense', name))).toThrow();
  expect(() => normalizeBusinessFields('category.create', categoryFields('credit'))).toThrow();
  expect(() => normalizeBusinessFields('category.update', { targetId: 'xxxx', remark: 'x' })).toThrow();
});

test('proposal intent: category actions require explicit category object and action', () => {
  expect(assertV3ProposalIntent('category.create', '新增一个餐饮支出分类')).toBe(true);
  expect(assertV3ProposalIntent('category.update', '把餐饮分类的备注改成常用')).toBe(true);
  expect(() => assertV3ProposalIntent('category.create', '新增待办')).toThrow();
  expect(() => assertV3ProposalIntent('category.create', '餐饮分类有哪些')).toThrow();
  expect(() => assertV3ProposalIntent('category.update', '记一笔餐饮支出')).toThrow();
});

test('category.create executes INSERT with server-assigned sort and no icon', async () => {
  const f = fixture();
  const proposal = await reviewed(f, 'category.create', categoryFields());
  const executed = await f.store.execute(USER, proposal.id, proposal.version);
  expect(executed.status).toBe('committed');
  const rows = Object.values(f.state().categories);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: '餐饮', type: 'expense', remark: '吃饭', sort: 1, is_deleted: 0 });
  expect(rows[0].icon_url).toBeUndefined();
  expect(executed.receipt.kind).toBe('category.create');
});

test('category.create rejects duplicate same-type name but allows same name across types', async () => {
  const f = fixture({ existing: [{ id: 'cat-existing', user_id: USER, name: '餐饮', type: 'expense', remark: '', sort: 1, is_deleted: 0 }] });
  await expect(f.store.create(USER, { kind: 'category.create', fields: categoryFields('expense', '餐饮') })).resolves.toBeTruthy(); // proposal creation passes
  const p = await reviewed(f, 'category.create', categoryFields('expense', '餐饮'));
  await expect(f.store.execute(USER, p.id, p.version)).rejects.toMatchObject({ code: 'AI_CATEGORY_DUPLICATE' });
  const other = await reviewed(f, 'category.create', categoryFields('income', '餐饮'));
  await expect(f.store.execute(USER, other.id, other.version)).resolves.toMatchObject({ status: 'committed' });
});

test('at most three category.create proposals per conversation', async () => {
  const f = fixture();
  for (let i = 1; i <= 3; i++) await f.store.create(USER, { kind: 'category.create', fields: categoryFields('expense', '分类' + i), conversationId: 'conv-1' });
  await expect(f.store.create(USER, { kind: 'category.create', fields: categoryFields('expense', '分类4'), conversationId: 'conv-1' })).rejects.toMatchObject({ code: 'AI_CATEGORY_LIMIT' });
  // Other conversations are unaffected.
  await expect(f.store.create(USER, { kind: 'category.create', fields: categoryFields('expense', '另一个'), conversationId: 'conv-2' })).resolves.toBeTruthy();
});

test('category.update edits only remark, preserves name/type/sort, supports clearing', async () => {
  const existing = [{ id: 'cat-1', user_id: USER, name: '餐饮', type: 'expense', remark: '旧备注', sort: 7, is_deleted: 0 }];
  const f = fixture({ existing });
  const p = await reviewed(f, 'category.update', { targetId: 'cat-1', remark: '新备注' });
  const executed = await f.store.execute(USER, p.id, p.version);
  expect(executed.status).toBe('committed');
  expect(f.state().categories['cat-1']).toMatchObject({ name: '餐饮', type: 'expense', sort: 7, remark: '新备注' });
  expect(executed.receipt.kind).toBe('category.update');
  const clear = await reviewed(f, 'category.update', { targetId: 'cat-1', remark: '' });
  await f.store.execute(USER, clear.id, clear.version);
  expect(f.state().categories['cat-1'].remark).toBe('');
});

test('category.update CAS: stale snapshot or missing/foreign target cannot execute', async () => {
  const existing = [{ id: 'cat-1', user_id: USER, name: '餐饮', type: 'expense', remark: '旧备注', sort: 7, is_deleted: 0 }];
  const f = fixture({ existing });
  const p = await reviewed(f, 'category.update', { targetId: 'cat-1', remark: '新备注' });
  f.state().categories['cat-1'].remark = '被别人改过';
  await expect(f.store.execute(USER, p.id, p.version)).rejects.toMatchObject({ code: 'AI_TARGET_CONFLICT' });
  await expect(f.store.create(USER, { kind: 'category.update', fields: { targetId: 'missing', remark: 'x' } })).rejects.toMatchObject({ code: 'AI_TARGET_NOT_FOUND' });
});
