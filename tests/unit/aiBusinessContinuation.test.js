const { randomUUID } = require('crypto');
const {
  TTL_MS, parseBudgetContinuationSource: parse, buildBusinessContinuation: build,
  readBusinessContinuation: read, sanitizeBusinessContinuation: sanitize, loadBusinessContinuation: load,
  selectBusinessContinuation: select, updateBusinessContinuation: update, clearBusinessContinuation: clear,
  summarizeBusinessContinuation: summary,
} = require('../../src/modules/ai/service/business/businessContinuation');

const NOW = Date.parse('2026-11-14T04:00:00Z');
const userId = 'owner-1', conversationId = randomUUID(), originTurnId = randomUUID();
const options = { userId, conversationId, now: NOW };
const sourceDate = '2026-11-14';
const message = '请登记下月预算，周期：月\n餐饮：3000元\n交通：800元\n购物：1200元';
const make = (text = message, extra = {}) => build({ ...options, originTurnId, sourceDate, message: text, ...extra });
const input = (state, index, extra = {}) => ({ taskId: state.taskId, revision: state.revision, itemId: state.items[index].itemId, ...extra });
const json = rows => `请登记预算 ${JSON.stringify({ 周期: '月', 预计日期: '2026-12-01', 预算: rows })}`;

describe('trusted budget continuation parsing', () => {
  test('explicit lines inherit source-relative month/cycle and precise amounts; never provider values', () => {
    const state = make();
    expect(state.items.map(item => item.fields)).toEqual([
      { title: '餐饮', budgetType: '吃', budgetAmount: '3000.00', cycle: '月', planDate: '2026-12-01' },
      { title: '交通', budgetType: '行', budgetAmount: '800.00', cycle: '月', planDate: '2026-12-01' },
      { title: '购物', budgetType: '买', budgetAmount: '1200.00', cycle: '月', planDate: '2026-12-01' },
    ]);
    expect(state.items.every(item => !Object.hasOwn(item.fields, 'currency') && item.proposalId === null)).toBe(true);
    expect(state.items.every(item => item.sourceText === message && item.sourceDate === sourceDate)).toBe(true);
    expect(make(message, { proposals: [{ kind: 'budget.create', fields: { budgetAmount: '9999' } }], taskContext: {} })).toEqual(state);
  });
  test('Chinese JSON array, registration object and per-item overrides remain explicit user source', () => {
    const rows = [{ 名称: '餐饮', 金额: 39.91, 类型: '吃' }, { title: '交通', budgetAmount: '1,234.50', budgetType: '行', cycle: '季', planDate: '2027-01-02' }];
    expect(make(json(rows)).items.map(item => item.fields.budgetAmount)).toEqual(['39.91', '1234.50']);
    expect(make(json(rows)).items[1].fields).toMatchObject({ cycle: '季', planDate: '2027-01-02' });
    expect(make(`请登记预算，2026年12月\n\`\`\`json\n${JSON.stringify(rows)}\n\`\`\``).items).toHaveLength(2);
    expect(make(JSON.stringify({ 登记预算: rows, 周期: '月', 日期: '2026-12' })).items).toHaveLength(2);
    expect(make(json([{ 标题: '餐饮', 金额: '10', 币种: 'CNY' }, { 标题: '购物', 金额: '20' }])).items[0].fields.currency).toBeUndefined();
  });
  test.each([
    '预算建议：\n餐饮：3000\n交通：800',
    '还有两笔预算没有登记',
    '两个都提交', '继续', '好的',
    '请记住预算示例：\n餐饮：3000\n交通：800',
    '不要登记预算\n餐饮：3000\n交通：800',
    '请登记预算\n餐饮、交通共3000元',
    '请登记预算\n餐饮：0\n交通：800',
    '请登记预算\n餐饮：1.005\n交通：800',
    '请登记预算\n餐饮：-20\n交通：800',
    '请登记预算\n餐饮：1e4\n交通：800',
    '请登记预算\n餐饮：3000\n交通：800\n我还有三个待办',
    '请登记预算\n餐饮：3000港币\n交通：800',
    '请登记预算，预计日期2026-02-30\n餐饮：3000\n交通：800',
  ])('untrusted, ambiguous or unsupported text does not build state (%s)', text => expect(make(text)).toBeNull());
  test.each([
    [{ 标题: '餐饮', 金额: '10', 币种: 'HKD' }, { 标题: '交通', 金额: '20' }],
    [{ 标题: '餐饮', 金额: '10', targetId: 'foreign' }, { 标题: '交通', 金额: '20' }],
    [{ 标题: '餐饮', 金额: '10', budgetAmount: '11' }, { 标题: '交通', 金额: '20' }],
    [{ 标题: '餐饮', 金额: '0.001' }, { 标题: '交通', 金额: '20' }],
  ])('JSON unknown fields, currency, aliases and precision never sneak into proposal (%j)', rows => expect(make(json(rows))).toBeNull());
  test('JSON preserves exact numeric tokens and refuses duplicate/prototype keys', () => {
    for (const amount of ['3000.00000000000000001', '1e3', '1.000', '9999999999.999999999999'])
      expect(make(`请登记预算[{"标题":"餐饮","金额":${amount}},{"标题":"交通","金额":20}]`)).toBeNull();
    expect(make('请登记预算[{"标题":"餐饮","金额":10,"金额":20},{"标题":"交通","金额":20}]')).toBeNull();
    expect(make('请登记预算[{"标题":"餐饮","金额":10,"__proto__":{}},{"标题":"交通","金额":20}]')).toBeNull();
    expect(make('请登记预算[{"标题":"餐饮","金额":39.91},{"标题":"交通","金额":20}]').items[0].fields.budgetAmount).toBe('39.91');
  });
  test('do not invent budgetType for unknown names or missing dates/cycles', () => {
    const state = make('请登记预算\n住房：3000\n交通：800');
    expect(state.items[0].missingFields).toEqual(['预算类型', '周期', '预计日期']);
    expect(state.items[1].missingFields).toEqual(['周期', '预计日期']);
    expect(select(state, input(state, 0), options).action).toBe('clarify');
  });
  test('source parser offers explicit rejection reason and bounds', () => {
    expect(parse({ message: '继续', sourceDate }).reason).toBe('explicit_batch_required');
    expect(parse({ message: '请登记预算[{bad}]', sourceDate }).reason).toBe('invalid_json');
    expect(make(json([{ 标题: '餐饮', 金额: '10' }]))).toBeNull();
    expect(make(json(Array.from({ length: 11 }, () => ({ 标题: '餐饮', 金额: '10' }))))).toBeNull();
    expect(make(message, { sourceDate: '2026-11-15' })).toBeNull();
  });
});

describe('continuation ownership, expiry, immutable evidence and tombstones', () => {
  test('identity fields, stable source item keys and dedup of original turn', () => {
    const state = make();
    expect(state).toMatchObject({ version: 1, taskId: originTurnId, revision: 1, userId, conversationId, originTurnId,
      expiresAt: NOW + TTL_MS, status: 'awaiting_selection' });
    expect(state.items[0]).toMatchObject({ index: 0, kind: 'budget.create', sourceText: message, sourceDate,
      status: 'remaining', proposalId: null, expiresAt: state.expiresAt });
    expect(state.items[0].fieldsDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(make().items[0].itemId).toBe(state.items[0].itemId);
    expect(make(message, { originTurnId: randomUUID() }).items[0].itemId).not.toBe(state.items[0].itemId);
    expect(make(message, { previous: state, now: NOW + 500 })).toEqual(state);
  });
  test.each([
    { userId: 'other-owner' }, { conversationId: randomUUID() }, { userId: undefined }, { conversationId: undefined },
  ])('read requires explicit caller ownership and conversation (%j)', changed => expect(read(make(), { ...options, ...changed })).toBeNull());
  test.each([
    value => { value.version = 2; }, value => { value.revision = 0; }, value => { value.expiresAt += TTL_MS; },
    value => { value.items[0].fields.budgetAmount = '9999.00'; }, value => { value.items[0].sourceText = '还有两笔预算'; },
    value => { value.items[0].fieldsDigest = 'a'.repeat(64); }, value => { value.items[0].kind = 'todo.create'; },
    value => { value.items[1].itemId = value.items[0].itemId; }, value => { value.items[1].index = 0; },
    value => { value.items[0].sourceDate = '2026-02-30'; }, value => { value.items[0].fields.currency = 'HKD'; },
    value => { value.items[0].fields.targetId = 'abc'; }, value => { value.status = 'executed'; },
  ])('tampered server metadata fails closed', mutate => { const state = make(); mutate(state); expect(read(state, options)).toBeNull(); });
  test('expiry is read-only; no expiry extension, retry or older marker resurrection', () => {
    const state = make(), expiredOptions = { ...options, now: state.expiresAt };
    const expired = read(state, expiredOptions);
    expect(expired.status).toBe('expired'); expect(sanitize(state, expiredOptions)).toBeNull();
    expect(read(expired, expiredOptions)).toEqual(expired);
    expect(() => select(state, input(state, 0), expiredOptions)).toThrow(expect.objectContaining({ code: 'AI_CONTINUATION_ENDED' }));
    expect(make(message, { previous: state, now: state.expiresAt + 1 }).status).toBe('expired');
    expect(load([{ meta: { business: { businessContinuation: state } } }, { meta: { business: { businessContinuation: null } } }], options)).toBeNull();
  });
  test.each(['cancelled', 'topic_changed', 'replaced'])('clear retains stable tombstone and latest loader refuses fallback (%s)', reason => {
    const state = make(), ended = clear(state, { taskId: state.taskId, revision: state.revision, reason }, options);
    expect(ended).toMatchObject({ taskId: state.taskId, revision: 2, status: 'cleared', clearReason: reason });
    expect(ended.items.every(item => item.status === 'cancelled')).toBe(true);
    expect(load([{ business: { businessContinuation: state } }, { meta: { business: { businessContinuation: ended } } }], options)).toEqual(ended);
    expect(sanitize(ended, options)).toBeNull();
    expect(make(message, { previous: ended })).toEqual(ended);
    expect(() => select(ended, input(ended, 0), options)).toThrow(expect.objectContaining({ code: 'AI_CONTINUATION_ENDED' }));
  });
});

describe('single proposal selection and uniquely bound amount supplement', () => {
  test('select only gives evidence and fields; original prepared card always wins until original receipt completion', () => {
    let state = make();
    const selection = select(state, input(state, 1), options);
    expect(selection).toMatchObject({ action: 'prepare_proposal', fields: { budgetAmount: '800.00' }, proposalId: null });
    expect(selection.sources).toEqual([{ turnId: originTurnId, text: message, sourceDate }]);
    expect(state.items.every(item => item.proposalId === null)).toBe(true);
    selection.fields.budgetAmount = '1'; expect(state.items[1].fields.budgetAmount).toBe('800.00');
    const proposalId = randomUUID();
    state = update(state, input(state, 1, { action: 'prepared', proposalId }), options);
    expect(state.revision).toBe(2);
    expect(select(state, input(state, 0), options)).toMatchObject({ action: 'restore_proposal', itemId: state.items[1].itemId, proposalId });
    expect(() => update(state, input(state, 0, { action: 'prepared', proposalId: randomUUID() }), options)).toThrow();
    expect(update(state, input(state, 1, { action: 'prepared', proposalId }), options)).toEqual(state);
    expect(() => update(state, input(state, 1, { action: 'completed', proposalId: randomUUID() }), options)).toThrow();
    state = update(state, input(state, 1, { action: 'completed', proposalId }), options);
    expect(select(state, input(state, 0), options).action).toBe('prepare_proposal');
    expect(summary(state, options).items.filter(item => item.status === 'remaining')).toHaveLength(2);
  });
  test('stale revision/item/unknown execution flags are refused', () => {
    const state = make();
    expect(() => select(state, { ...input(state, 0), revision: 2 }, options)).toThrow();
    expect(() => select(state, { ...input(state, 0), itemId: make(message, { originTurnId: randomUUID() }).items[0].itemId }, options)).toThrow();
    expect(() => select(state, { ...input(state, 0), execute: true }, options)).toThrow();
    expect(() => update(state, input(state, 0, { action: 'execute' }), options)).toThrow();
    expect(() => update(state, input(state, 0, { action: 'prepared', proposalId: randomUUID(), fields: {} }), options)).toThrow();
  });
  test('one uniquely missing amount requires explicit binding before a bare number is accepted', () => {
    const text = '请登记下月预算\n餐饮：待补充\n交通：800';
    let state = make(text), originalDigest = state.items[0].fieldsDigest;
    const supplement = { action: 'supplement', message: '3000', sourceDate, turnId: randomUUID() };
    expect(() => update(state, input(state, 0, supplement), options)).toThrow();
    state = update(state, input(state, 0, { action: 'bind_input' }), options);
    expect(state.status).toBe('awaiting_input');
    state = update(state, input(state, 0, supplement), options);
    expect(state.items[0].fields.budgetAmount).toBe('3000.00');
    expect(state.items[0].fieldsDigest).not.toBe(originalDigest);
    expect(state.items[0].sourceText).toBe(text);
    expect(select(state, input(state, 0), options).sources).toEqual([
      { turnId: originTurnId, sourceDate, text }, { turnId: supplement.turnId, sourceDate, text: '3000' },
    ]);
    expect(read(state, options)).toEqual(state);
  });
  test('multiple missing amounts, another required field, foreign currencies or arbitrary prose cannot bind/complete', () => {
    for (const text of ['请登记下月预算\n餐饮：待补\n交通：待补', '请登记预算\n住房：待补\n交通：800']) {
      const state = make(text); expect(state).not.toBeNull();
      expect(() => update(state, input(state, 0, { action: 'bind_input' }), options)).toThrow();
    }
    let state = make('请登记下月预算\n餐饮：待补\n交通：800');
    state = update(state, input(state, 0, { action: 'bind_input' }), options);
    for (const message of ['好的', '3000港币', '3000和800', '3e3', '3000.001', '0', '把3000用于交通'])
      expect(() => update(state, input(state, 0, { action: 'supplement', message, sourceDate, turnId: randomUUID() }), options)).toThrow();
  });
  test('entire batch completes only by original proposal receipts and keeps completed tombstone', () => {
    let state = make();
    for (let index = 0; index < 3; index++) {
      const proposalId = randomUUID();
      state = update(state, input(state, index, { action: 'prepared', proposalId }), options);
      state = update(state, input(state, index, { action: index === 2 ? 'cancelled' : 'completed', proposalId }), options);
    }
    expect(state.status).toBe('completed');
    expect(state.revision).toBe(7);
    expect(sanitize(state, options)).toBeNull();
    expect(summary(state, options).userId).toBeUndefined();
    expect(summary(state, options).items[0].supplementSources).toBeUndefined();
  });
});
