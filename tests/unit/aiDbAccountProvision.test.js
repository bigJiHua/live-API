// AI 数据库账户供给工具的纯函数单测（不连真库；真库回归见 temp/api-logs-archive 证据）
const { parseArgs, assertOptions, assertAiAccountName, parseGrantLine, planGrants } = require('../../tools/ai-db-account-provision');
const { TABLES } = require('../../tools/ai-business-read-grants');

describe('ai-db-account-provision 参数解析', () => {
  test('默认参数与子命令', () => {
    const options = parseArgs(['plan']);
    expect(options.command).toBe('plan');
    expect(options.host).toBe('localhost');
    expect(options.role).toBe('readonly');
    expect(options.apply).toBe(false);
    expect(options.generate).toBe(false);
  });

  test('子命令与开关解析', () => {
    const options = parseArgs(['apply', '--host=10.0.0.5', '--role=writer', '--write-db=aiacc_x',
      '--write-tables=a,b', '--password-env=AI_PW', '--generate', '--apply', '--user=ai_probe']);
    expect(options.command).toBe('apply');
    expect(options.host).toBe('10.0.0.5');
    expect(options.role).toBe('writer');
    expect(options.writeDb).toBe('aiacc_x');
    expect(options.writeTables).toEqual(['a', 'b']);
    expect(options.passwordEnv).toBe('AI_PW');
    expect(options.generate).toBe(true);
    expect(options.apply).toBe(true);
    expect(options.user).toBe('ai_probe');
  });

  test('未知参数直接拒绝', () => {
    expect(() => parseArgs(['plan', '--wat=1'])).toThrow(/未知参数/);
  });
});

describe('ai-db-account-provision 参数门禁', () => {
  test('非法子命令/角色/通配 host 被拒绝', () => {
    expect(() => assertOptions(parseArgs(['nope']))).toThrow(/用法/);
    expect(() => assertOptions(parseArgs(['plan', '--role=admin']))).toThrow(/--role/);
    expect(() => assertOptions(parseArgs(['plan', '--host=%']))).toThrow(/host/);
    expect(() => assertOptions(parseArgs(['plan', '--user=bad-name']))).toThrow(/账号名非法/);
  });

  test('写账号必须显式给库与表', () => {
    expect(() => assertOptions(parseArgs(['apply', '--role=writer']))).toThrow(/--write-db/);
    expect(() => assertOptions(parseArgs(['apply', '--role=writer', '--write-db=aiacc_x']))).toThrow(/--write-tables/);
    expect(() => assertOptions(parseArgs(['apply', '--role=writer', '--write-db=aiacc_x', '--write-tables=drop!'])))
      .toThrow(/写表名非法/);
  });

  test('drop 必须显式 --yes', () => {
    expect(() => assertOptions(parseArgs(['drop']))).toThrow(/--yes/);
    expect(() => assertOptions(parseArgs(['drop', '--yes']))).not.toThrow();
  });

  test('契约：操作目标必须 ai 开头且非 root', () => {
    expect(() => assertAiAccountName('ai_readonly', 'apply')).not.toThrow();
    expect(() => assertAiAccountName('AI_READER', 'apply')).not.toThrow();
    expect(() => assertAiAccountName('app_writer', 'apply')).toThrow(/ai 开头/);
    expect(() => assertAiAccountName('reader_ai', 'rotate')).toThrow(/ai 开头/);
    expect(() => assertAiAccountName('root', 'apply')).toThrow(/root/);
  });
});

describe('ai-db-account-provision 授权解析', () => {
  test('表级授权', () => {
    const parsed = parseGrantLine("GRANT SELECT ON `live_dev`.`account` TO 'ai_readonly'@'localhost'");
    expect(parsed.level).toBe('table');
    expect(parsed.schema).toBe('live_dev');
    expect(parsed.table).toBe('account');
    expect(parsed.privileges).toEqual(['SELECT']);
  });

  test('库级授权与全局 USAGE', () => {
    const schema = parseGrantLine("GRANT SELECT ON `live_ai_test`.* TO 'ai_readonly'@'localhost'");
    expect(schema.level).toBe('schema');
    expect(schema.table).toBe('*');
    const usage = parseGrantLine("GRANT USAGE ON *.* TO 'ai_readonly'@'localhost'");
    expect(usage.level).toBe('global');
  });

  test('非授权行返回 null', () => {
    expect(parseGrantLine('some other line')).toBeNull();
  });
});

describe('ai-db-account-provision 授权盘点', () => {
  const grants = [
    "GRANT USAGE ON *.* TO 'ai_readonly'@'localhost'",
    ...TABLES.map(table => `GRANT SELECT ON \`live_dev\`.\`${table}\` TO 'ai_readonly'@'localhost'`),
    "GRANT SELECT ON `live_ai_test`.* TO 'ai_readonly'@'localhost'",
    "GRANT INSERT ON `live_dev`.`account` TO 'ai_readonly'@'localhost'",
  ];

  test('白名单齐备、无缺口', () => {
    const plan = planGrants(grants, { targetSchema: 'live_dev', whitelist: TABLES });
    expect(plan.missing).toEqual([]);
    expect(plan.grantedCount).toBe(TABLES.length);
  });

  test('多库授权与写权限被单独标出', () => {
    const plan = planGrants(grants, { targetSchema: 'live_dev', whitelist: TABLES });
    expect(plan.extra.some(item => item.schema === 'live_ai_test')).toBe(true);
    expect(plan.nonSelect.length).toBe(1);
    expect(plan.nonSelect[0].privileges).toEqual(['INSERT']);
  });

  test('缺失表被点名，敏感表不入白名单', () => {
    const partial = grants.filter(line => !line.includes('`bus_category`'));
    const plan = planGrants(partial, { targetSchema: 'live_dev', whitelist: TABLES });
    expect(plan.missing).toEqual(['bus_category']);
    expect(TABLES).not.toContain('user_info');
    expect(TABLES).not.toContain('security_verify_log');
    expect(TABLES).not.toContain('device_crypto');
  });
});
