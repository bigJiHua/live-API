const { buildDigestPrompt, sanitizeTurnDigest, extractDigest, createDigestQueue } = require('../../src/modules/ai/service/conversation/contextDigest');
const { buildContextSummary } = require('../../src/modules/ai/service/orchestration/modelContext');

// 2026-11-17（PLAN_AI_CONTEXT_SUMMARY 阶段二）：模型语义摘要（懒生成 + 默认关闭）。
describe('turn digest', () => {
  test('the prompt forbids internal identifiers and execution claims', () => {
    const prompt = buildDigestPrompt('尾号 6001 的流水', '共 10 笔，合计 3832.94 元');
    expect(prompt).toContain('禁止输出任何 ID、ref');
    expect(prompt).toContain('≤ 160 个字'.replace('≤ ', '不超过 '));
    expect(prompt).toContain('6001');
  });

  test('a digest drops internal identifier shapes and keeps the plain text', () => {
    const digest = sanitizeTurnDigest('查了 r_0123456789abcdef 与 q_0123456789abcdef0123456789abcdef 的流水，结果如下');
    expect(digest).not.toContain('r_0123456789abcdef');
    expect(digest).not.toContain('q_0123456789abcdef');
    expect(digest).toContain('流水');
  });

  test('a digest is capped at 160 Unicode characters', () => {
    expect(Array.from(sanitizeTurnDigest('长'.repeat(600))).length).toBe(160);
    expect(Array.from(sanitizeTurnDigest('😀'.repeat(200))).length).toBe(160);
  });

  test('exact whole-response JSON and text fences are unwrapped before parsing', () => {
    expect(extractDigest('```json\n{"summary":"带围栏摘要"}\n```')).toBe('带围栏摘要');
    expect(extractDigest('```text\n普通摘要\n```')).toBe('普通摘要');
    expect(extractDigest('```\n{"digest":"无标签摘要"}\n```')).toBe('无标签摘要');
    expect(extractDigest('```JSON\r\n"字符串摘要"\r\n```')).toBe('字符串摘要');
  });

  test.each(['```json\n[]\n```', '```text\n\n```', '["摘要"]', '{"unknown":"不支持"}',
    '```json\n{"summary":"摘要"}\n```\n尾随正文', '{"summary":"摘要"} 额外指令',
    '```text\n前块\n```\n```text\n后块\n```', '```json\n不是JSON\n```'])('invalid digest envelope is rejected: %s', value => {
    expect(extractDigest(value)).toBeNull();
  });

  test('overlong scrubbed source excerpts keep their head and final constraint with codepoint-safe bounds', () => {
    const user = '开头主题' + '😀'.repeat(1500) + '结尾限制：不要保存或执行';
    const answer = '开头答复' + '😀'.repeat(1500) + '结尾更正：未保存';
    const prompt = buildDigestPrompt(user, answer);
    const userPart = prompt.split('用户：')[1].split('\n助手：')[0], answerPart = prompt.split('\n助手：')[1];
    expect(userPart.startsWith('开头主题')).toBe(true); expect(userPart.endsWith('结尾限制：不要保存或执行')).toBe(true);
    expect(answerPart.startsWith('开头答复')).toBe(true); expect(answerPart.endsWith('结尾更正：未保存')).toBe(true);
    expect(Array.from(userPart)).toHaveLength(1200); expect(Array.from(answerPart)).toHaveLength(1200);
    expect(userPart).toContain('[中间内容省略]'); expect(prompt.isWellFormed()).toBe(true);
  });

  test('the digest body is read from plain text or a JSON answer', () => {
    expect(extractDigest('一句话摘要')).toBe('一句话摘要');
    expect(extractDigest('{"summary":"另一句摘要"}')).toBe('另一句摘要');
    expect(extractDigest('')).toBeNull();
  });
});

describe('digest queue compatibility', () => {
  test('the unsafe unowned/raw-prose queue is deliberately rejected', () => {
    expect(() => createDigestQueue({ executor: { execute: jest.fn() }, provider: jest.fn() })).toThrow(/runtime\/provider\/grants/);
  });
  test('input and output go through real egress before length slicing', () => {
    const secret = 'sk-' + 'a'.repeat(32);
    const prompt = buildDigestPrompt('邮箱 person@example.com 电话 13812345678 ' + secret, '访问 https://private.example/a');
    expect(prompt).not.toContain('person@example.com'); expect(prompt).not.toContain('13812345678');
    expect(prompt).not.toContain(secret); expect(prompt).not.toContain('https://private.example');
    const digest = sanitizeTurnDigest('结果 ' + 'a'.repeat(149) + secret + ' person@example.com');
    expect(digest).not.toContain(secret); expect(digest).not.toContain('person@example.com');
  });
});

describe('digest in the context summary', () => {
  test('a model digest wins over the mechanical excerpt', () => {
    const summary = buildContextSummary(null, [{ user: '上个月呢', sourceDate: '2026-11-01', status: 'completed',
      answer: '机械摘录的原文答复', turnDigest: '模型摘要：查了上个月的总览' }]);
    expect(summary.items[0].text).toContain('模型摘要：查了上个月的总览');
    expect(summary.items[0].text).not.toContain('机械摘录的原文答复');
  });

  test('without a digest the deterministic excerpt stays', () => {
    const summary = buildContextSummary(null, [{ user: '上个月呢', sourceDate: '2026-11-01', status: 'completed', answer: '机械摘录' }]);
    expect(summary.items[0].text).toBe('上个月呢；答：机械摘录');
  });
});