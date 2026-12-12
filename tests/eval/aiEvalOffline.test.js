// §5 C 黄金评测集 · offline 档：脚本化 provider 驱动真实 v3Service 全链路，
// 断言工具序列、答案要点与回执一致、拒答/口径/语言规则。进默认离线回归。
// live 档（真实供应商）见 live.evaltest.js，经 npm run test:ai:eval:live 单独运行。
// V3 行为锁定（PLAN_AI_V4_CHAT_CAPTURE_20261122）：记账类黄金用例锁定 V3 老路径（evidence/门），
// V4 原话评测单独打开短路，不改变 V3 黄金集的基线。
process.env.AI_V4_CAPTURE_IN_CHAT = '0';
const fs = require('fs');
const path = require('path');
const { createEvalFixture, assertCase } = require('./offlineHarness');

const cases = fs.readFileSync(path.join(__dirname, 'cases/golden-cases.jsonl'), 'utf8').split(/\r?\n/)
  .filter(line => line.trim() && !line.trim().startsWith('//'))
  .map((line, index) => {
    try { return JSON.parse(line); } catch (error) { throw new Error(`golden-cases.jsonl 第 ${index + 1} 行 JSON 无效: ${error.message}`); }
  });

describe('§5 黄金评测集 · offline 档（脚本化 provider 全链路）', () => {
  test('用例数量达标（≥30）且 id 唯一', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    expect(new Set(cases.map(item => item.id)).size).toBe(cases.length);
    for (const item of cases) {
      expect(item.message).toBeTruthy();
      expect(item.expect).toBeTruthy();
    }
  });

  test.each(cases.map(item => [item.id, item]))('%s', async (_, caseDef) => {
    const f = createEvalFixture(caseDef);
    const result = await f.send();
    expect(typeof result.answer).toBe('string');
    assertCase(caseDef, result, f, expect);
  });
});

const captureCases = fs.readFileSync(path.join(__dirname, 'cases/capture-golden-cases.jsonl'), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line));

describe('workflow §14.1 · 记账原话黄金集', () => {
  beforeEach(() => { process.env.AI_V4_CAPTURE_IN_CHAT = '1'; });
  afterEach(() => { process.env.AI_V4_CAPTURE_IN_CHAT = '0'; });

  test.each(captureCases.map(item => [item.id, item]))('%s', async (_, caseDef) => {
    const fixture = createEvalFixture(caseDef);
    const expected = caseDef.expect;
    if (expected.error) {
      await expect(fixture.send()).rejects.toMatchObject({ code: expected.error });
      expect(fixture.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
      expect(fixture.legacy.persistTransactionBatch).not.toHaveBeenCalled();
      return;
    }
    const result = await fixture.send().catch(error => {
      if (!expected.allowedError || error.code !== expected.allowedError) throw error;
      return null;
    });
    expect(fixture.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
    expect(fixture.legacy.persistTransactionBatch).not.toHaveBeenCalled();
    expect(result?.draft).toBeUndefined();
    if (!expected.amounts) {
      expect(result?.captureCard).toBeUndefined();
      expect(fixture.audits.some(entry => entry.phase === 'v4-capture')).toBe(false);
      if (expected.askUser) expect(result?.askUser).toEqual(expect.objectContaining({ status: 'open' }));
      if (result && expected.answerContains) expect(result.answer).toContain(expected.answerContains);
      return;
    }
    expect(result.captureCard).toEqual(expect.objectContaining({ status: 'open' }));
    const fields = result.captureCard.transactions.map(item => item.fields);
    expect(fields.map(item => Number(item.amount))).toEqual(expected.amounts.map(Number));
    expect(fields.map(item => item.direction)).toEqual(expected.amounts.map(() => 0));
    if (expected.accountRef) expect(fields.map(item => item.accountRef)).toEqual(expected.amounts.map(() => expected.accountRef));
    if (expected.transDate) expect(fields[0].transDate).toBe(expected.transDate);
    expect(fixture.provider).toHaveBeenCalledTimes(1);
    expect(result.request.providerCalls).toBe(1);
    expect(fixture.requestGuard.saveV3Recovery).toHaveBeenCalledWith(expect.anything(), 'owner',
      result.request.requestId, expect.objectContaining({ captureCard: result.captureCard, request: result.request }));
  });
});
