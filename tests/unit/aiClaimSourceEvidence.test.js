const { createClaimSourceEvidence, publicClaimSourceEvidence, claimTokenEvidence, suggestionTokenEvidence } =
  require('../../src/modules/ai/service/claims/claimSourceEvidence');
const { canonical, literalNumber } = require('../../src/modules/ai/service/claims/v3Evidence');

// Pure server-side contracts only: no database/provider, global numeric evidence
// or main guard imports. Tokens have the production numberTokens shape.
const text = '餐饮预算2280元，发生日期2026-10-02，币种CNY';
const row = (body = text, extra = {}) => ({ turnId: 'internal-turn-uuid', sourceDate: '2026-10-02', text: body, role: 'user', ...extra });
const catalog = body => createClaimSourceEvidence({ userSources: [row(body)] });
const quote = (body = text, attribution = '你之前提供的原话：') => `${attribution}“${body}”。`;
function token(sentence, raw = '2280', from = 0, value) {
  const index = sentence.indexOf(raw, from);
  const number = raw.replace(/\s*(?:元|条)$/, '');
  return { index, end: index + raw.length, raw,
    value: value ?? (number.includes(',') ? canonical(number.replace(/,/g, '')) : literalNumber(number)) };
}
const claim = (sentence, evidence = catalog(), raw = '2280') => claimTokenEvidence(sentence, token(sentence, raw), evidence);
const suggestion = (sentence, raw = '1', value = '1') => suggestionTokenEvidence(sentence, token(sentence, raw, 0, value));

test('stale 2280 is authorized only as exactly attributed earlier user input', () => {
  const sentence = quote();
  const [span] = claim(sentence);
  expect(span).toEqual({ role: 'user-source', index: sentence.indexOf(text), end: sentence.indexOf(text) + text.length });
  expect(claim('当前餐饮预算2280元。')).toEqual([]);
});
test('common Chinese provenance forms still require the complete source quotation', () => {
  for (const prefix of ['您此前输入的原文：', '你曾经说过：', '用户原先写下的内容是：', '根据你的原始输入：', '你提供过的信息：'])
    expect(claim(quote(text, prefix))[0]?.role).toBe('user-source');
});
test('common English provenance identifies input, not a ledger fact', () => {
  const body = 'Dining budget USD 2280 on 2026-10-02';
  for (const prefix of ['You previously provided: ', 'The user earlier wrote: ', 'According to your original input: ', 'Your previous message was: '])
    expect(claim(quote(body, prefix), catalog(body))[0]?.role).toBe('user-source');
});
test('explicit attribution date is bound to the authenticated source date', () => {
  expect(claim(quote(text, '2026-10-02 你之前提供的原话：'))).toHaveLength(1);
  expect(claim(quote(text, 'on 2026-10-02 You originally wrote: '))).toHaveLength(1);
  expect(claim(quote(text, '2026-11-15 你之前提供的原话：'))).toEqual([]);
});
test('source date must be a real loader date', () => {
  for (const sourceDate of [null, 'today', '2026-02-30', '2026-13-01'])
    expect(() => createClaimSourceEvidence({ userSources: [row(text, { sourceDate })] })).toThrow(TypeError);
});
test('literal values are derived from actual quoted text with exact precision and signs', () => {
  for (const [body, raw, value] of [['旧预算2,280元', '2,280', '2280'], ['旧预算二千二百八十元', '二千二百八十元', '2280'],
    ['当时收益负二百元', '负二百元', '-200'], ['旧收益9007199254740993.0001元', '9007199254740993.0001', '9007199254740993.0001']]) {
    const sentence = quote(body);
    expect(claimTokenEvidence(sentence, token(sentence, raw, 0, value), catalog(body))).toHaveLength(1);
  }
});
test('a wrong object with the same 2280 is not an authorized quotation', () => {
  expect(claim(quote(text.replace('餐饮', '交通')))).toEqual([]);
});
test('a wrong source event date with the same 2280 is rejected', () => {
  expect(claim(quote(text.replace('2026-10-02', '2026-11-15')))).toEqual([]);
});
test('wrong currency is rejected even with unchanged numeric value', () => {
  expect(claim(quote(text.replace('CNY', 'USD')))).toEqual([]);
  expect(claim(quote(text.replace('元', '美元')))).toEqual([]);
});
test('external object/date/currency rebinding is outside the attribution grammar', () => {
  for (const prefix of ['交通预算，你之前提供的原话：', '你之前提供的美元金额原话：', '今天你之前提供的原话：'])
    expect(claim(quote(text, prefix))).toEqual([]);
});
test('partial source quotations are deliberately not implemented', () => {
  expect(claim(quote('餐饮预算2280元'))).toEqual([]);
});
test('unquoted paraphrases and a trailing input qualifier are not provenance', () => {
  for (const sentence of ['你之前提供的餐饮预算是2280元。', '餐饮预算2280元，是你之前提供的。', `“${text}”是你之前提供的。`])
    expect(claim(sentence)).toEqual([]);
});
test('the role span does not authorize a number outside the quote', () => {
  const sentence = `你之前提供的原话：“${text}”，当前余额2280元。`;
  expect(claimTokenEvidence(sentence, token(sentence, '2280', sentence.indexOf('当前')), catalog())).toEqual([]);
});
test('ledger actual prefixes cannot be laundered by later attribution', () => {
  for (const prefix of ['当前余额，根据你之前提供的原话：', '实际已保存，你之前提供的原话：', 'Ledger balance, you previously provided: '])
    expect(claim(quote(text, prefix))).toEqual([]);
});
test('已登记 inside exact user input remains user-claimed rather than proven true', () => {
  const body = '餐饮预算已登记2280元';
  expect(claim(quote(body), catalog(body))[0]?.role).toBe('user-source');
  expect(claim(`已登记餐饮预算2280元。`, catalog(body))).toEqual([]);
});
test('actual ledger assertions appended in the same clause block the quote exemption', () => {
  for (const suffix of ['，当前余额2280元。', '，已保存1条草稿。', '，这些都是实际登记的。'])
    expect(claim(quote().replace(/。$/, suffix))).toEqual([]);
});
test('two equal numeric occurrences never become a global allowance', () => {
  const evidence = catalog();
  expect(claim(quote(), evidence)).toHaveLength(1);
  expect(claim('账本实际金额2280元。', evidence)).toEqual([]);
  expect(claim('如果余额2280元，可以按此建议处理。', evidence)).toEqual([]);
});
test('JSON, spread, object, arrays and forged public catalogs have no private brand', () => {
  const evidence = catalog();
  for (const fake of [JSON.parse(JSON.stringify(evidence)), { ...evidence }, {}, [row()], { userSources: [row()] }, publicClaimSourceEvidence(evidence)])
    expect(claim(quote(), fake)).toEqual([]);
});
test('catalog is immutable and snapshots caller rows before subsequent mutation', () => {
  const source = row(), userSources = [source], evidence = createClaimSourceEvidence({ userSources });
  source.text = '交通预算9999元'; source.sourceDate = '2026-11-15'; userSources.length = 0;
  expect(Object.isFrozen(evidence)).toBe(true);
  expect(claim(quote(), evidence)).toHaveLength(1);
  expect(claim(quote(source.text), evidence, '9999')).toEqual([]);
});
test('assistant/tool/model roles cannot supply user evidence; role-less loader rows can', () => {
  for (const role of ['assistant', 'tool', 'model', 'user-source', 'suggestion'])
    expect(() => createClaimSourceEvidence({ userSources: [row(text, { role })] })).toThrow(TypeError);
  expect(claim(quote(), createClaimSourceEvidence({ userSources: [row(text, { role: undefined })] }))).toHaveLength(1);
});
test('incomplete sources, summaries and fields are never inferred recursively', () => {
  for (const source of [{ text }, { ...row(), turnId: '' }, { ...row(), text: '' }, { ...row(), text: { amount: '2280' } }])
    expect(() => createClaimSourceEvidence({ userSources: [source] })).toThrow(TypeError);
  const evidence = createClaimSourceEvidence({ modelSources: [row()], sources: [row()], fields: { amount: '2280' } });
  expect(claim(quote(), evidence)).toEqual([]);
});
test('conflicting duplicate internal source identities fail closed', () => {
  expect(() => createClaimSourceEvidence({ userSources: [row(), row('交通预算2280元')] })).toThrow('Conflicting user source');
});
test('source and history limits are bounded, including the full 1500-character quote', () => {
  const body = '原'.repeat(1495) + '2280元';
  expect(claim(quote(body), catalog(body))).toHaveLength(1);
  expect(() => catalog(body + '。')).toThrow(TypeError);
  expect(() => createClaimSourceEvidence({ userSources: Array.from({ length: 17 }, (_, i) => row(text, { turnId: String(i) })) })).toThrow(TypeError);
});
test('credentials and UUIDs never leak through catalogs, public views, spans or errors', () => {
  const secret = 'DB_PASSWORD=PRIVATE_SECRET', body = `旧预算2280元 ${secret}`;
  const evidence = createClaimSourceEvidence({ userSources: [row(body, { credential: secret })] });
  const span = claim(quote(body), evidence);
  const output = JSON.stringify({ evidence, public: publicClaimSourceEvidence(evidence), span });
  expect(output).not.toContain(secret);
  expect(output).not.toContain('internal-turn-uuid');
  expect(output).not.toContain(body);
  expect(Object.isFrozen(publicClaimSourceEvidence(evidence))).toBe(true);
  expect(publicClaimSourceEvidence({ userSources: [row()] })).toEqual({ userSourceCount: 0 });
  try { createClaimSourceEvidence({ userSources: [row(body, { role: secret })] }); }
  catch (error) { expect(error.message).not.toContain(secret); }
});
test('conditional Chinese draft actions authorize only the one draft count', () => {
  for (const sentence of ['如果需要，可以生成1条待核对草稿。', '若您愿意，可为您准备一条待确认的草稿。', '如你想要，可以准备1条待核对草稿。']) {
    const raw = sentence.includes('一条') ? '一条' : '1';
    expect(suggestion(sentence, raw)[0]?.role).toBe('suggestion');
  }
});
test('conditional English draft actions authorize only one pending-review draft', () => {
  expect(suggestion('If needed, I can generate 1 pending-review draft.')).toHaveLength(1);
  expect(suggestion('If you want it, we could prepare one unconfirmed draft.', 'one')).toHaveLength(1);
});
test('the same count1 as a saved/current/ledger fact is never a suggestion', () => {
  for (const sentence of ['已保存1条待核对草稿。', '当前有1条待核对草稿。', '如果需要，可以生成1条待核对草稿，已登记。',
    '实际已保存，如果需要，可生成1条待核对草稿。', 'Currently 1 draft is saved.']) expect(suggestion(sentence)).toEqual([]);
});
test('conditional monetary amounts, other counts and financial conditions are not suggestions', () => {
  for (const sentence of ['如果余额2280元，可以生成1条待核对草稿。', '如果需要，可以生成2280元待核对草稿。',
    '如果需要，可生成1元待核对草稿。', '如果需要，可以生成2条待核对草稿。', '建议生成1条待核对草稿。',
    'If actual balance is 2280, we can prepare 1 pending-review draft.']) expect(suggestion(sentence)).toEqual([]);
});
test('numeric value/index/raw tampering, substrings and wrong count spans are rejected', () => {
  const sentence = quote(), genuine = token(sentence);
  for (const changed of [{ value: '9999' }, { raw: '280', index: genuine.index + 1, value: '280' }, { end: genuine.end + 1 }, { index: -1 }, { value: null }])
    expect(claimTokenEvidence(sentence, { ...genuine, ...changed }, catalog())).toEqual([]);
  const action = '如果需要，可生成1条待核对草稿。';
  expect(suggestionTokenEvidence(action, { ...token(action, '1'), value: '2280' })).toEqual([]);
  expect(suggestionTokenEvidence(action, token(action, '1条待核对', 0, '1'))).toEqual([]);
});
test('unqualified references, nested source quotations and copied model markers stay unimplemented', () => {
  expect(claim(quote(text, '[source internal-turn-uuid] 你之前提供的原话：'))).toEqual([]);
  const body = '你说“预算2280元”';
  expect(claim(quote(body), catalog(body))).toEqual([]);
  expect(claimTokenEvidence(quote(), token(quote()), null)).toEqual([]);
});
