/**
 * pinSecurityGuard AI 豁免语义回归护栏（2026-11-15 负责人定式）
 *
 * ## 定式
 * 「锁定系统是拦截的；大量请求不拦截而已」：
 * - 锁定态（硬锁 pin_status=3 / 软锁 action_type='lock'）对 AI 照常拦截；
 * - 30 秒放行窗计数、全局频率、敏感方法、待验证（含频率超限写入的
 *   pending 记录）都不对 AI 生效 —— /ai 页一次并发十余请求不再被
 *   误伤成「触发安全验证」PIN 弹窗。
 *
 * ## 断言设计（语义而非实现，同 pinGuardCookieChannel.test.js）
 * db.execute 按 SQL 片段分发桩数据；「被拦截」的判据 = res.json 收到
 * 8303/8304 业务码；「放行」的判据 = next 被调用且 res 不被触碰。
 */

process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test-jwt-secret-0123456789abcdef0123456789abcdef";

jest.mock("../../src/common/config/db", () => ({
  execute: jest.fn(),
}));
jest.mock("../../src/common/middleware/pinLockGuard", () => ({
  matchProtected: jest.fn(() => null),
}));
jest.mock("../../src/common/utils/rsaKeys", () => ({
  resolvePassword: jest.fn(() => null),
}));

const jwt = require("jsonwebtoken");
const db = require("../../src/common/config/db");
const { pinSecurityGuard } = require("../../src/common/middleware/pinSecurityGuard");

/** 按 SQL 片段分发：user_info 查 PIN / security_verify_log 查最新记录 / 写操作统一成功 */
function stubDb({ latest = null } = {}) {
  db.execute.mockImplementation(async (sql) => {
    if (sql.includes("user_info")) return [[{ pin_code: "bcrypt-hash" }], []];
    if (sql.includes("security_verify_log") && sql.includes("SELECT *")) {
      return [latest ? [latest] : [], []];
    }
    return [{ insertId: 1, affectedRows: 1 }, []];
  });
}

function makeReqRes({ url = "/api/v1/card/list", method = "GET", cookie = {} } = {}) {
  const req = { headers: {}, cookies: cookie, originalUrl: url, method, body: {} };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  let nextCalled = false;
  const next = () => { nextCalled = true; };
  return { req, res, next, isNext: () => nextCalled };
}

function tokenFor(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET);
}

async function run(req, res, next) {
  await pinSecurityGuard(req, res, next);
}

describe("pinSecurityGuard AI 豁免：大量请求类不拦截", () => {
  beforeEach(() => {
    db.execute.mockReset();
    db.execute.mockResolvedValue([[], []]);
  });

  test("AI + 频率超限写入的 pending 记录（pin_status=0）→ 放行，不弹 8303", async () => {
    stubDb({ latest: { id: 1, pin_status: 0, action_type: "verify", error_count: 0 } });
    const { req, res, next, isNext } = makeReqRes({
      url: "/api/v1/ai/v3/chat/stream", method: "POST", cookie: { finance_token: tokenFor("u-ai") },
    });
    await run(req, res, next);
    expect(isNext()).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
  });

  test("AI + 无任何验证记录 → 放行且不插待验证记录", async () => {
    stubDb({ latest: null });
    const { req, res, next, isNext } = makeReqRes({
      url: "/api/v1/ai/logs", cookie: { finance_token: tokenFor("u-ai") },
    });
    await run(req, res, next);
    expect(isNext()).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
    const writes = db.execute.mock.calls.filter(([sql]) => !sql.includes("SELECT"));
    expect(writes).toHaveLength(0);
  });

  test("非 AI + pending 记录 → 照旧弹 8303「请输入 PIN」（对照面）", async () => {
    stubDb({ latest: { id: 2, pin_status: 0, action_type: "verify", error_count: 0 } });
    const { req, res, next, isNext } = makeReqRes({
      url: "/api/v1/card/list", cookie: { finance_token: tokenFor("u-pin") },
    });
    await run(req, res, next);
    expect(isNext()).toBe(false);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 8303 }));
  });
});

describe("pinSecurityGuard AI 豁免：锁定态照常拦截", () => {
  beforeEach(() => {
    db.execute.mockReset();
    db.execute.mockResolvedValue([[], []]);
  });

  test("AI + 软锁（锁定系统，action_type='lock'）→ 8303 拦截", async () => {
    stubDb({ latest: { id: 3, pin_status: 0, action_type: "lock", error_count: 0 } });
    const { req, res, next, isNext } = makeReqRes({
      url: "/api/v1/ai/v3/chat/stream", method: "POST", cookie: { finance_token: tokenFor("u-ai") },
    });
    await run(req, res, next);
    expect(isNext()).toBe(false);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 8303 }));
  });

  test("AI + 硬锁（pin_status=3 且在锁定期内）→ 8304 拦截", async () => {
    stubDb({ latest: { id: 4, pin_status: 3, action_type: "verify", error_count: 3,
      create_time: new Date(Date.now() - 5 * 60000) } });
    const { req, res, next, isNext } = makeReqRes({
      url: "/api/v1/ai/logs", cookie: { finance_token: tokenFor("u-ai") },
    });
    await run(req, res, next);
    expect(isNext()).toBe(false);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 8304 }));
  });
});
