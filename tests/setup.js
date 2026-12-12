// 测试全局设置文件
// 在所有测试运行前执行

// 设置测试环境变量
require('./helpers/testPaths');
process.env.NODE_ENV = 'test';
process.env.DB_HOST = 'localhost';
process.env.DB_USER = 'root';
process.env.DB_PASSWORD = '';
process.env.DB_NAME = 'live_test';
process.env.JWT_SECRET = 'test-jwt-secret-key';

// 确定性快路径（PLAN_AI_V3_FASTPATH_EXTENSION_20261125）在生产默认全开；
// 但既有 V3 回归集验证的是**模型路径**上的证据门/纠错/claims 契约（例如刻意让模型说错数字，
// 断言服务端能拦住）。这些场景一旦被免生成短路，测试就测不到目标代码。
// 因此测试环境默认关闭新增的五条快路径（capture/FP-1 是既有能力，保持开启）；
// 需要验证全开行为的用例可在自己的 beforeAll 里显式写回 '1'（见 tests/unit/aiV3FastPath.test.js）。
//
// 2026-11-25 第三轮审计 P2 补充（**收敛为注释约定，不加自动恢复**）：
// 试过在 afterEach 里自动恢复这些开关，结果反而制造了 52 项新失败——
// 某些回归集在 `beforeAll` 里显式开启快路径（用来验证「接管后少一次调用」），
// afterEach 会把它们的值重置掉，导致同一文件里后续用例的调用次数发生变化。
// 正确做法：
//   · 文件级隔离由本文件（setup.js）保证——jest 每个测试文件都会加载一次 setup，
//     默认值在这里重设，某个文件残留的 env 不会带到下一个文件；
//   · **文件内部**若要改开关，必须在自己的 afterAll 里恢复（见 tests/unit/aiV3FastPath.test.js）。
if (process.env.AI_FASTPATH_ALL !== '0') {
  for (const key of ['AI_FASTPATH_SUPPLEMENT', 'AI_FASTPATH_QUERY_GROUNDED', 'AI_FASTPATH_MEMORY_FINALIZE',
    'AI_FASTPATH_BUDGET_REGEX', 'AI_FASTPATH_REISSUE', 'AI_FASTPATH_RECORD_SWITCH']) process.env[key] = '0';
  process.env.AI_FASTPATH_QUERY_ZERO_MODE = 'off';
}

// 全局后置钩子
afterAll(async () => {
  // 测试完成后清理资源
  console.log('测试完成');
});
