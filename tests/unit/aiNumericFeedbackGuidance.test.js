const fs = require('fs');
const path = require('path');

// 2026-11-18：月度收支趋势图表的纠正轮反复失败——根因是模型心算的「11」（12行-当月）
// 作为 calculate 算式输入，连带使 8024.49/15071.14 的整条计算回执失效。
// 校验口径不放宽；这里钉住纠正反馈必须把根因与可执行改法说清。
test('the numeric correction feedback names derived-input and rounding pitfalls', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/modules/ai/service/orchestration/v3Service.js'), 'utf8');
  expect(source).toContain('像「12个月减去当月=11」这类自己心算的月数/笔数/行数不算来源');
  expect(source).toContain('它作为算式输入会连带使整个calculate回执无效');
  expect(source).toContain('7371.62 不能写成 7371');
  // 两处纠正入口都走同一份指引，不出现旧版只列数字的文案。
  expect(source.match(/NUMERIC_FEEDBACK_GUIDANCE/g).length).toBeGreaterThanOrEqual(3);
  expect(source).not.toContain('算式输入也必须有来源，不能把待证明的数直接作为算式；无法核验时');
});