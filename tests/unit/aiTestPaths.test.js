const os = require('os');
const path = require('path');
const { testRoot, tempRoot, cacheDirectory } = require('../helpers/testPaths');

test('所有 Jest 入口在启动阶段将临时数据和缓存放工作区 temp，拒绝 C 盘', () => {
  expect(testRoot).toBe(path.resolve(__dirname, '../../../temp/api-tools-oneoff/test-runtime'));
  expect(os.tmpdir()).toBe(tempRoot);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) expect(process.env[key]).toBe(tempRoot);
  for (const file of ['jest.config', 'jest.real.config', 'jest.eval.config'])
    expect(require(`../../${file}`).cacheDirectory).toBe(cacheDirectory);
  if (process.platform === 'win32') {
    expect(tempRoot).not.toMatch(/^c:/i);
    expect(cacheDirectory).not.toMatch(/^c:/i);
  }
});
