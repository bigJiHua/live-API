// AI 只读账号运行时引导的纯函数单测（不连真库；真库回归见 temp/api-logs-archive 证据）
const { stripAdminCredentials, ensureAiReadAccount, ADMIN_USER_KEY, ADMIN_PASSWORD_KEY, BLOCK_BEGIN, BLOCK_END } =
  require('../../src/common/config/aiDbAccount');
const { evaluateReadGrants, AI_ACCOUNT_NAME_PATTERN, TABLES, forbidden } = require('../../src/common/config/aiReadTables');

describe('aiDbAccount .env 管理员凭据剥离', () => {
  test('标记块整段删除，其它内容不变', () => {
    const content = [
      'NODE_ENV=development',
      BLOCK_BEGIN,
      '# AI_DB_ROOT_USER：建号用的数据库管理员账号。',
      'AI_DB_ROOT_USER=root',
      'AI_DB_ROOT_PASSWORD=secret',
      BLOCK_END,
      'AI_DB_NAME=live_dev',
      '',
    ].join('\n');
    const result = stripAdminCredentials(content);
    expect(result.removed).toBe(true);
    expect(result.method).toBe('marker');
    expect(result.text).not.toContain('AI_DB_ROOT_USER');
    expect(result.text).not.toContain('AI_DB_ROOT_PASSWORD');
    expect(result.text).toContain('NODE_ENV=development');
    expect(result.text).toContain('AI_DB_NAME=live_dev');
  });

  test('无标记时按键值行与提到键名的注释行删除', () => {
    const content = [
      '# AI_DB_ROOT_USER：管理员账号',
      'AI_DB_ROOT_USER=root',
      'AI_DB_ROOT_PASSWORD=secret',
      'PORT=7788',
      '',
    ].join('\n');
    const result = stripAdminCredentials(content);
    expect(result.removed).toBe(true);
    expect(result.method).toBe('lines');
    expect(result.text).not.toContain('AI_DB_ROOT');
    expect(result.text).toContain('PORT=7788');
  });

  test('没有可删内容时原样返回', () => {
    const content = 'PORT=7788\n';
    const result = stripAdminCredentials(content);
    expect(result.removed).toBe(false);
    expect(result.text).toBe(content);
  });
});

describe('aiReadTables 授权评估', () => {
  const grants = [
    "GRANT USAGE ON *.* TO 'ai_readonly'@'localhost'",
    ...TABLES.map(table => `GRANT SELECT ON \`live_dev\`.\`${table}\` TO 'ai_readonly'@'localhost'`),
  ];

  test('白名单齐备即就绪', () => {
    const plan = evaluateReadGrants(grants, { schema: 'live_dev' });
    expect(plan.ready).toBe(true);
    expect(plan.missing).toEqual([]);
    expect(plan.nonSelect).toEqual([]);
    expect(plan.forbiddenReachable).toEqual([]);
  });

  test('缺表被点名', () => {
    const partial = grants.filter(line => !line.includes('`budget`'));
    const plan = evaluateReadGrants(partial, { schema: 'live_dev' });
    expect(plan.ready).toBe(false);
    expect(plan.missing).toEqual(['budget']);
  });

  test('敏感表被授权即视为不就绪', () => {
    const leaked = [...grants, "GRANT SELECT ON `live_dev`.`user_info` TO 'ai_readonly'@'localhost'"];
    const plan = evaluateReadGrants(leaked, { schema: 'live_dev' });
    expect(plan.ready).toBe(false);
    expect(plan.forbiddenReachable).toContain('user_info');
  });

  test('写权限被单独标出', () => {
    const writable = [...grants, "GRANT INSERT ON `live_dev`.`account` TO 'ai_readonly'@'localhost'"];
    const plan = evaluateReadGrants(writable, { schema: 'live_dev' });
    expect(plan.ready).toBe(false);
    expect(plan.nonSelect.length).toBe(1);
  });

  test('敏感表不在白名单内', () => {
    for (const table of forbidden) expect(TABLES).not.toContain(table);
  });
});

describe('ensureAiReadAccount 早退分支（不连库）', () => {
  const silent = { log: () => {}, warn: () => {}, error: () => {} };

  test('AI 未启用时直接跳过', async () => {
    const result = await ensureAiReadAccount({ AI_MODE: 'disabled' }, { logger: silent, envPath: 'nonexistent' });
    expect(result.status).toBe('ai-disabled');
    expect(result.provisioned).toBe(false);
  });

  test('虚构账本模式跳过', async () => {
    const result = await ensureAiReadAccount({ AI_MODE: 'deepseek', AI_SYNTHETIC_DATA: 'true' }, { logger: silent, envPath: 'nonexistent' });
    expect(result.status).toBe('synthetic-mode');
  });

  test('只读账号配置不全时不动作', async () => {
    const result = await ensureAiReadAccount({ AI_MODE: 'deepseek', AI_DB_NAME: 'live_dev' }, { logger: silent, envPath: 'nonexistent' });
    expect(result.status).toBe('incomplete-config');
  });
});

describe('唯一 AI 读账号契约早退（不连库）', () => {
  const silent = { log: () => {}, warn: () => {}, error: () => {} };
  const base = { AI_MODE: 'deepseek', AI_DB_HOST: '127.0.0.1', AI_DB_PORT: '3306',
    AI_DB_NAME: 'live_dev', AI_DB_USER: 'ai_probe', AI_DB_PASSWORD: 'fixture-password' };

  test('非 ai 前缀账号名拒绝且不触库', async () => {
    const result = await ensureAiReadAccount({ ...base, AI_DB_USER: 'app_user' }, { logger: silent, envPath: 'nonexistent' });
    expect(result.status).toBe('invalid-ai-account');
    expect(result.provisioned).toBe(false);
  });

  test('root 账号名拒绝', async () => {
    const result = await ensureAiReadAccount({ ...base, AI_DB_USER: 'root' }, { logger: silent, envPath: 'nonexistent' });
    expect(result.status).toBe('invalid-ai-account');
  });

  test('AI_DB_NAME 与 DB_NAME 异库拒绝', async () => {
    const result = await ensureAiReadAccount({ ...base, DB_NAME: 'another_ledger' }, { logger: silent, envPath: 'nonexistent' });
    expect(result.status).toBe('invalid-ai-account');
  });

  test('契约账号名 + 同库不触发契约早退（落到后续探测分支）', async () => {
    // 无管理员凭据：契约通过后应走到 needs-admin，而不是 invalid-ai-account
    const result = await ensureAiReadAccount({ ...base, DB_NAME: 'live_dev' }, { logger: silent, envPath: 'nonexistent' });
    expect(result.status).toBe('needs-admin');
  });
});

describe('引导凭据键名约定', () => {
  test('两个引导槽位固定命名', () => {
    expect(ADMIN_USER_KEY).toBe('AI_DB_ROOT_USER');
    expect(ADMIN_PASSWORD_KEY).toBe('AI_DB_ROOT_PASSWORD');
  });

  test('契约正则单一来源：ai 前缀 + 字母数字下划线', () => {
    expect(AI_ACCOUNT_NAME_PATTERN.test('ai_readonly')).toBe(true);
    expect(AI_ACCOUNT_NAME_PATTERN.test('AI_READER')).toBe(true);
    expect(AI_ACCOUNT_NAME_PATTERN.test('app_user')).toBe(false);
    expect(AI_ACCOUNT_NAME_PATTERN.test('ai-user')).toBe(false);
  });
});
