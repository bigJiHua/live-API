# 测试目录 (tests)

本目录包含项目的单元测试和集成测试文件。

## 测试框架

项目使用 **Jest** 作为测试框架。

## 目录结构

```
tests/
├─ setup.js           # 测试全局设置
├─ unit/             # 单元测试
│  └─ example.test.js
└─ integration/      # 集成测试
    └─ example.test.js
```

## 运行测试

2026-11-14 `agent.md` 约束：测试文件、截图及临时数据禁止 C 盘。三个 Jest 配置在启动加载时复用 `helpers/testPaths.js`，设置 TEMP/TMP/TMPDIR 到工作区 `temp/api-tools-oneoff/test-runtime/api/temp`，转换缓存到同目录的 `jest-cache`；测试清理仅限自己的唯一前缀目录。`--no-cache` 不等于禁止写转换缓存，不能用它代替 D 盘路径配置。真库 memory/personalization root 也注入隔离测试目录，不读写开发默认 data。单独启动自写脚本仍须先设置 D 盘临时环境；日志与验收证据遵循根 `agent.md`。

```bash
# 运行所有测试
npm test

# 运行单元测试
npm run test:unit

# 运行集成测试
npm run test:integration

# 生成测试覆盖率报告
npm run test:coverage

# 监听模式（文件变更时自动运行测试）
npm run test:watch
```

## 测试示例

```javascript
const sum = require('./sum');

describe('数学运算', () => {
  test('加法运算', () => {
    expect(sum(1, 2)).toBe(3);
  });
});
```

## 编写测试

1. 测试文件以 `.test.js` 或 `.spec.js` 结尾
2. 使用 `describe()` 组织测试用例
3. 使用 `test()` 或 `it()` 定义单个测试
4. 使用 `expect()` 断言结果

## 注意事项

- 测试环境使用独立的测试数据库
- 避免在测试中修改生产数据
- 测试应该是独立的、可重复的

---

## 更新日志

### 5月28日
- 新增 `setup.js` 测试环境配置文件。
- 新增 `unit/crypto.test.js`、`unit/idUtils.test.js` 单元测试。
