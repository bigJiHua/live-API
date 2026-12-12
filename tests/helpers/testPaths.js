const fs = require('fs');
const path = require('path');

// 测试临时数据与转换缓存只落工作区 temp，不能使用 C 盘系统临时目录。
const testRoot = path.resolve(__dirname, '../../../temp/api-tools-oneoff/test-runtime');
const tempRoot = path.join(testRoot, 'api', 'temp');
const cacheDirectory = path.join(testRoot, 'api', 'jest-cache');
if (process.platform === 'win32' && /^c:/i.test(testRoot)) throw new Error('测试临时目录不能放 C 盘');
fs.mkdirSync(tempRoot, { recursive: true });
process.env.TEMP = tempRoot;
process.env.TMP = tempRoot;
process.env.TMPDIR = tempRoot;
module.exports = { testRoot, tempRoot, cacheDirectory };
