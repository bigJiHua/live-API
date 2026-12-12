jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Real DB forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Real DB forbidden'); }) }));
const { fixture, final } = require('../fixtures/aiV3MemoryFixture');
const task = messages => JSON.parse(messages.find(item => item.content?.startsWith('TASK_INPUT:\n')).content.slice('TASK_INPUT:\n'.length));
const feedback = messages => messages.filter(item => item.role === 'system').map(item => {
  try { return JSON.parse(item.content); } catch { return null; }
}).findLast(item => item?.validationStage);

const budget = evidence => final({ answer: '请核对预算草稿。', proposal: { kind: 'budget.create',
  fields: { title: '购物预算', budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-08' }, evidence } });

test.each([
  '记住：新增预算时先提醒我核对。',
  '记住：新增预算1500元时先问我。然后新增待办，明天取快递。',
])('memory body cannot authorize a final budget proposal: %s', async message => {
  const malicious = (_, messages) => budget({ sourceTurn: task(messages).currentTurn, quote: message });
  const corrected = (_, messages) => {
    expect(feedback(messages)).toMatchObject({ code: 'AI_ACTION_NOT_REQUESTED', validationStage: 'proposal-intent' });
    return final({ answer: '本轮不新增预算。' });
  };
  const f = fixture([malicious, malicious, malicious, corrected]);
  f.state.businessPolicy.domains.push('budget'); f.state.businessPolicy.actions.push('budget.create');
  const result = await f.send(message, { mode: 'operate' });
  expect(result.proposal).toBeFalsy(); expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
});

test.each(['新增购物预算1500港币。', '新增购物预算HKD 1500。', '新增购物预算HKD1500。', '新增购物预算$1500。', '新增购物预算CAD 1500。', '新增购物预算ＨＫＤ１５００。'])('foreign budget input cannot be silently persisted as CNY: %s', async message => {
  const wrong = (_, messages) => budget({ sourceTurn: task(messages).currentTurn, quote: message });
  const f = fixture([wrong, wrong, (_, messages) => {
    expect(feedback(messages)).toMatchObject({ code: 'AI_INVALID_INPUT', validationStage: 'proposal-intent',
      issues: expect.arrayContaining([expect.objectContaining({ rule: 'proposal.currencyUnsupported' })]) });
    return final({ answer: '此预算通道没有外币字段，请在原预算入口核对。' });
  }]);
  f.state.businessPolicy.domains.push('budget'); f.state.businessPolicy.actions.push('budget.create');
  const result = await f.send(message);
  expect(result.proposal).toBeFalsy(); expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
});

test('unrelated historical money is not a source for a current budget request', async () => {
  const old = '昨天买菜1500元，现金付';
  const wrong = (_, messages) => budget({ sourceTurn: task(messages).userTurns.indexOf(old), quote: old });
  const f = fixture([wrong, wrong, (_, messages) => {
    expect(feedback(messages)).toMatchObject({ code: 'AI_AMOUNT_NOT_EXPLICIT', validationStage: 'amount-evidence' });
    return final({ answer: '请明确本次预算金额。' });
  }]);
  f.history.push({ role: 'user', content: old, turnId: 'old-source', sourceDate: '2026-11-07' },
    { role: 'assistant', content: '已结束。', turnId: 'old-source' });
  f.state.businessPolicy.domains.push('budget'); f.state.businessPolicy.actions.push('budget.create');
  const result = await f.send('新增购物预算1000元。');
  expect(result.proposal).toBeFalsy(); expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
});
