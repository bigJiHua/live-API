// V3 行为锁定（PLAN_AI_V4_CHAT_CAPTURE_20261122）：V3 待补金额续接重放，套件级关闭 V4 对话内短路。
process.env.AI_V4_CAPTURE_IN_CHAT = '0';
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Real DB forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Real DB forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden'); }) }));
const { fixture, final, calls, id } = require('../fixtures/aiV3MemoryFixture');
const { buildPendingTransactionContext, sanitizePendingTransactionContext } = require('../../src/modules/ai/service/business/pendingTransactions');
const { buildTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');
const db = require('../../src/common/config/db');
const { deepseekChat } = require('../../src/modules/ai/service/core/deepseek');
const original = '中午吃了一份麻辣烫，用招商银行卡付的。';
const amountReply = '17 块 8 毛 6，信用卡。';
const date = '2026-11-13';
const taskInput = messages => JSON.parse(messages.find(message => message.role === 'user' && message.content.startsWith('TASK_INPUT:\n')).content.slice(12));
function responder(_, messages, __, options) {
  if (!options.json && !messages.some(message => message.role === 'tool')) return calls('list_choices', { domain: 'finance' });
  const input = taskInput(messages), choices = JSON.parse(messages.findLast(message => message.role === 'tool').content).choices;
  const sourceTurn = input.userTurns.indexOf(original), pending = input.pendingTransactions?.items[0];
  const current = input.userTurns.at(-1), hasAmount = current !== original;
  const amountSource = pending?.amount != null ? pending.evidence.sourceTurn : input.currentTurn;
  const origin = pending?.evidence.transactionSourceTurn ?? sourceTurn;
  const evidence = hasAmount ? { sourceTurn: amountSource, quote: input.userTurns[amountSource],
    transactionSourceTurn: origin, transactionQuote: original } : { sourceTurn, quote: original };
  const item = { kind: 'transaction.create', fields: { direction: 0, amount: hasAmount ? '17.86' : null,
    currency: 'CNY', transDate: date, payMethod: '银行卡', remark: '麻辣烫',
    accountRef: /信用卡/.test(current) ? choices.cards.find(card => card.type === 'credit').ref : null,
    categoryRef: choices.categories[0].ref }, evidence };
  return final({ answer: hasAmount ? '请核对这笔麻辣烫草稿。' : '请补充金额并选择招商卡。',
    ...(item.fields.accountRef && hasAmount ? { proposal: item } : { clarification: { items: [item] } }) });
}
function setup(clock = () => new Date('2026-11-13T14:22:00Z'), responses = Array(8).fill(responder)) {
  const f = fixture(responses, { clock, memoryStore: { list: jest.fn(async () => ({ files: [], count: 0, warnings: [] })) } });
  f.raw.choices.cards = [
    { id: 'cmb-salary', name: '工资储蓄卡', bankName: '招商银行', type: 'debit', cardType: 'debit', tail: '1234' },
    { id: 'cmb-daily', name: '日常信用卡', bankName: '招商银行', type: 'credit', cardType: 'credit', tail: '5678' },
  ];
  return f;
}
afterEach(() => { expect(db.execute).not.toHaveBeenCalled(); expect(db.getConnection).not.toHaveBeenCalled(); expect(deepseekChat).not.toHaveBeenCalled(); });

test('missing lunch amount and two bank choices continue as one transaction from the exact user reply', async () => {
  const f = setup(), first = await f.send(original);
  expect(first.pendingTask.items).toHaveLength(1);
  expect(first.pendingTask.items[0]).toMatchObject({ fields: { amount: null, transDate: date }, missingFields: ['金额', '账户'] });
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  const at = f.provider.mock.calls.length, result = await f.send(amountReply);
  expect(taskInput(f.provider.mock.calls[at][1]).taskContext.mode).toBe('pending-supplement');
  expect(result.pendingTask).toMatchObject({ taskId: first.pendingTask.taskId, status: 'awaiting_confirmation',
    items: [{ fields: { amount: '17.86', transDate: date }, sourceText: `${original}\n${amountReply}` }] });
  expect(result.draft).toBeUndefined();
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test('an amount first, then card selection keeps the same pending task and both evidence sources', async () => {
  const f = setup(); await f.send(original);
  const taskId = f.state.pendingContext.taskId;
  const second = await f.send('17 块 8 毛 6。');
  expect(second.pendingTask).toMatchObject({ taskId, items: [{ fields: { amount: '17.86' }, missingFields: ['账户'] }] });
  expect(f.state.pendingContext.sources.map(source => source.text)).toEqual([original, '17 块 8 毛 6。']);
  const result = await f.send('信用卡。');
  expect(result.pendingTask).toMatchObject({ taskId, status: 'awaiting_confirmation',
    items: [{ fields: { amount: '17.86', transDate: date }, sourceText: `${original}\n17 块 8 毛 6。\n信用卡。` }] });
  expect(result.draft).toBeUndefined();
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test('cross-day amount completion uses the original lunch date and original bank selection', async () => {
  let instant = new Date('2026-11-13T14:22:00Z');
  const f = setup(() => instant); await f.send(original);
  instant = new Date('2026-11-14T02:24:00Z');
  const result = await f.send(amountReply);
  expect(result.pendingTask.items[0]).toMatchObject({ fields: { amount: '17.86', transDate: date } });
  expect(result.draft).toBeUndefined();
});

test('legacy conversation without trusted pending state offers a specific confirmation without saving a draft', async () => {
  const f = setup(), turnId = id();
  f.history.push({ role: 'user', turnId, content: original, sourceDate: date },
    { role: 'assistant', turnId, content: '请补充金额并确认工资储蓄卡或日常信用卡。' });
  const result = await f.send(amountReply);
  expect(result.pendingTask).toMatchObject({ status: 'awaiting_confirmation', items: [{ fields: { amount: '17.86', transDate: date },
    missingFields: ['续接确认'], sourceText: `${original}\n${amountReply}` }] });
  expect(result.draft).toBeUndefined();
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  expect(sanitizePendingTransactionContext(f.state.pendingContext, { conversationId: f.conversationId, now: new Date('2026-11-13T14:24:00Z') })).toBeNull();
});

test.each(['pending', 'committed'])('a %s draft blocks another historical confirmation for the same original transaction', async status => {
  const f = setup(), turnId = id();
  f.history.push({ role: 'user', turnId, content: original, sourceDate: date }, { role: 'assistant', turnId, content: '请查看原草稿。' });
  f.state.latestDraftId = id();
  f.legacy.getDraft.mockResolvedValue({ conversationId: f.conversationId, status, originalText: `${original}\n${amountReply}` });
  const result = await f.send(amountReply);
  expect(result.draft).toBeUndefined(); expect(result.pendingTask).toBeUndefined();
  expect(result.answer).toMatch(status === 'committed' ? /已经有入账回执/ : /已经有草稿/);
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test('newer batch cards cannot hide the original transaction receipt outside the three-draft model window', async () => {
  const f = setup(), turnId = id(), originalDraft = id();
  f.history.push({ role: 'user', turnId, content: original, sourceDate: date },
    { role: 'assistant', turnId, content: '原草稿。', draftId: originalDraft });
  for (const content of ['另一顿饭花了20元', '后来买菜花了30元']) {
    const turnId = id(), draftIds = [id(), id(), id()]; f.state.latestDraftId = draftIds[0];
    f.history.push({ role: 'user', turnId, content, sourceDate: date }, { role: 'assistant', turnId, content: '后来的草稿。', draftIds });
  }
  f.legacy.getDraft.mockImplementation(async (_, draftId) => ({ conversationId: f.conversationId, status: 'committed',
    originalText: draftId === originalDraft ? `${original}\n${amountReply}` : '其它交易' }));
  const result = await f.send(amountReply);
  expect(result.pendingTask).toBeUndefined(); expect(result.answer).toMatch(/已经有入账回执/);
  expect(f.legacy.getDraft).toHaveBeenCalledWith(expect.anything(), originalDraft);
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test('a missing model origin is replaced by the trusted pending transaction source without saving a draft', async () => {
  let invalidOnce = false;
  const invalid = (...args) => {
    const result = responder(...args), parsed = JSON.parse(result.content);
    if (!args[3]?.json || !parsed?.proposal || invalidOnce) return result;
    invalidOnce = true; delete parsed.proposal.evidence.transactionSourceTurn; delete parsed.proposal.evidence.transactionQuote;
    return final(parsed);
  };
  const f = setup(undefined, Array(10).fill(invalid)); await f.send(original);
  const result = await f.send(amountReply);
  expect(invalidOnce).toBe(true);
  expect(result.pendingTask.items[0]).toMatchObject({ fields: { amount: '17.86', transDate: date }, sourceText: `${original}\n${amountReply}` });
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test('the original date wins over an unsupported model date from the supplement day', async () => {
  let invalidOnce = false;
  const invalid = (...args) => {
    const result = responder(...args), parsed = JSON.parse(result.content);
    if (!args[3]?.json || !parsed?.proposal || invalidOnce) return result;
    invalidOnce = true; parsed.proposal.fields.transDate = '2026-11-14'; return final(parsed);
  };
  let instant = new Date('2026-11-13T14:22:00Z');
  const f = setup(() => instant, Array(10).fill(invalid));
  await f.send(original); instant = new Date('2026-11-14T02:24:00Z');
  const result = await f.send(amountReply);
  expect(result.request.providerCalls).toBeLessThanOrEqual(5);
  expect(invalidOnce).toBe(true);
  expect(result.pendingTask.items[0].fields.transDate).toBe(date);
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test('an unrelated history amount cannot fill a missing lunch amount, even with a valid original transaction quote', async () => {
  const f = setup(); await f.send(original);
  const foreignTurn = id();
  f.history.push({ role: 'user', turnId: foreignTurn, content: '另一顿饭花了17.86元。', sourceDate: date },
    { role: 'assistant', turnId: foreignTurn, content: '收到。' });
  f.provider.mockImplementation(async (_, messages, __, options) => {
    const result = responder(_, messages, __, options);
    if (!options.json || !result.content) return result;
    const output = JSON.parse(result.content);
    if (output.proposal) {
      const input = taskInput(messages);
      output.proposal.evidence.sourceTurn = input.userTurns.indexOf('另一顿饭花了17.86元。');
      output.proposal.evidence.quote = '另一顿饭花了17.86元。';
    }
    return final(output);
  });
  const result = await f.send('信用卡。');
  expect(result.pendingTask.items[0]).toMatchObject({ fields: { amount: null }, missingFields: expect.arrayContaining(['金额']) });
  expect(result.draft).toBeUndefined();
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  expect(f.state.pendingContext.items[0].fields.amount).toBeNull();
});

test('a replaced pending revision cannot use a stale selected index to change the current task', async () => {
  const f = setup();
  const first = await f.send(original);
  const { taskId, revision } = first.pendingTask;
  await f.send('17 块 8 毛 6。');
  expect(f.state.pendingContext.revision).toBeGreaterThan(revision);
  const callsBefore = f.provider.mock.calls.length;
  await expect(f.send('信用卡。', { pendingSelection: { taskId, revision, itemIndex: 0 } })).rejects.toMatchObject({ code: 'AI_PENDING_CONFLICT' });
  expect(f.provider.mock.calls).toHaveLength(callsBefore);
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test('a date supplement updates only the selected same-price item even when the model cites its sibling', async () => {
  const f = setup(undefined, Array(6).fill((_, messages, __, options) => {
    if (!options.json && !messages.some(message => message.role === 'tool')) return calls('list_choices', { domain: 'finance' });
    const input = taskInput(messages);
    return final({ answer: '请核对原任务。', clarification: { items: [{ kind: 'transaction.create',
      fields: { direction: 0, amount: '17.86', currency: 'CNY', transDate: '2026-11-12', payMethod: '银行卡', remark: '第一笔' },
      evidence: input.pendingTransactions.items[0].evidence }] } });
  }));
  const origin = '午餐支出17.86元；晚餐支出17.86元。';
  const turnId = id();
  f.history.push({ role: 'user', content: '昨天去取快递', turnId: id(), sourceDate: date },
    { role: 'user', content: origin, turnId, sourceDate: date }, { role: 'assistant', content: '请补齐日期和账户。', turnId });
  f.state.pendingContext = buildPendingTransactionContext({ conversationId: f.conversationId, turnId,
    now: new Date('2026-11-13T14:22:00Z'), userTurns: [origin], userTurnDates: [date], userTurnIds: [turnId],
    transactions: ['午餐', '晚餐'].map((remark, index) => ({ fields: { direction: 0, amount: '17.86', currency: 'CNY',
      transDate: index === 0 ? date : null, remark, payMethod: '银行卡' }, evidence: { sourceTurn: 0, quote: `${remark}支出17.86元` },
      missingFields: index === 0 ? ['账户'] : ['日期', '账户'] })) });
  const task = f.state.pendingContext;
  const result = await f.send('昨天', { pendingSelection: { taskId: task.taskId, revision: task.revision, itemIndex: 1 } });
  expect(result.pendingTask.taskId).toBe(task.taskId);
  expect(result.pendingTask.revision).toBeGreaterThan(task.revision);
  expect(result.pendingTask.items.map(item => [item.fields.remark, item.fields.amount, item.fields.transDate]))
    .toEqual([['午餐', '17.86', date], ['晚餐', '17.86', '2026-11-12']]);
  expect(f.state.pendingContext.items[1].evidence).toMatchObject({ quote: '晚餐支出17.86元', dateQuote: '昨天' });
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

test.each(['17 块 8 毛 6，信用卡。', '17.86', '金额是17.86元', '十七块八毛六，信用卡。'])
  ('only the missing-amount task accepts this monetary supplement: %s', message => {
    const pendingContext = { status: 'awaiting_input', items: [{ fields: { amount: null }, missingFields: ['金额'] }] };
    expect(buildTaskContext({ message, today: date, pendingContext }).mode).toBe('pending-supplement');
    expect(buildTaskContext({ message, today: date }).mode).not.toBe('pending-supplement');
  });
test.each(['我有17元预算', '今天又买了17元午饭，用信用卡', '查17元的消费', '不用记了'])
  ('unrelated or cancelled input cannot complete the missing-amount lunch: %s', message => {
    const pendingContext = { status: 'awaiting_input', items: [{ fields: { amount: null }, missingFields: ['金额'] }] };
    expect(buildTaskContext({ message, today: date, pendingContext, adjacentPendingTask: true }).mode).not.toBe('pending-supplement');
  });

test('an amount and purchase detail resume only the immediately preceding single missing-amount item', () => {
  const item = { fields: { amount: null }, missingFields: ['金额'] };
  const pendingContext = { status: 'awaiting_input', items: [item] };
  const input = { message: '38.62 元。 超市购物', today: date, pendingContext };
  expect(buildTaskContext({ ...input, adjacentPendingTask: true }).mode).toBe('pending-supplement');
  expect(buildTaskContext(input).mode).toBe('record');
  expect(buildTaskContext({ ...input, pendingContext: { ...pendingContext, items: [item, item] },
    adjacentPendingTask: true }).mode).toBe('record');
  for (const message of ['17元。今天又买了午饭', '17元。午饭购物；另外23元饮料', '17元。昨天购物'])
    expect(buildTaskContext({ ...input, message, adjacentPendingTask: true }).mode).toBe('record');
});
