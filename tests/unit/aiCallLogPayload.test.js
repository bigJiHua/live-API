const { createCallLogStore } = require('../../src/modules/ai/service/core/callLog');
const flush = () => new Promise(resolve => setImmediate(resolve));
const auditPayload = async value => {
  const rows = [], store = createCallLogStore({ executor: { execute: jest.fn(async (_sql, params) => { rows.push(params); return [{ affectedRows: 1 }]; }) } });
  store.record({ userId: 'fixture-owner', phase: 'provider', request: value, response: value });
  await flush();
  expect(rows).toHaveLength(1); expect(rows[0][4]).toBe('provider');
  return { request: rows[0][9], response: rows[0][10] };
};
test('large audit request remains valid bounded JSON with useful round metadata', async () => {
  const rows = [], executor = { execute: jest.fn(async (_sql, params) => { rows.push(params); return [{ affectedRows: 1 }]; }) };
  const store = createCallLogStore({ executor });
  store.record({ userId: 'fixture-owner', phase: 'provider', request: { round: 3, finalRound: false, maxTokens: 4096,
    messages: [{ role: 'system', content: 'fixed' }, { role: 'tool', content: '中'.repeat(50000) }], tools: [],
    apiKey: 'synthetic-secret' }, response: { diagnostics: { responseBytes: 262145, finishReason: null, streamStage: 'receiving' } } });
  await flush();
  const request = JSON.parse(rows[0][9]);
  expect(Buffer.byteLength(rows[0][9])).toBeLessThanOrEqual(64 * 1024);
  expect(request).toMatchObject({ truncated: true, summary: { round: 3, finalRound: false, maxTokens: 4096,
    messageCount: 2, roles: { system: 1, tool: 1 } } });
  expect(rows[0][9]).not.toContain('synthetic-secret');
  expect(JSON.parse(rows[0][10]).diagnostics.responseBytes).toBe(262145);
});

test.each(['token', 'secret', 'access_token', 'accessToken', 'refresh_token', 'apiKey', 'api_key', 'authorization', 'password'])
  ('unknown %s credentials in nested encoded tool JSON never reach stored payloads', async name => {
    const secret = 'opaque-credential-not-in-env';
    const value = { messages: [{ role: 'tool', content: JSON.stringify({ [name]: secret, nested: { [name]: { raw: secret } },
      columns: [{ key: 'amount', label: '金额', type: 'money' }], rows: [{ amount: '10.00' }] }) }] };
    const payload = await auditPayload(value);
    for (const text of Object.values(payload)) {
      expect(text).not.toContain(secret);
      const tool = JSON.parse(JSON.parse(text).messages[0].content);
      expect(tool[name]).toBe('[已擦除]'); expect(tool.nested[name]).toBe('[已擦除]');
      expect(tool.columns[0].key).toBe('amount'); expect(tool.rows).toEqual([{ amount: '10.00' }]);
    }
  });

test('decoded JSON receives redaction on every nested encoding layer including stringified strings', async () => {
  const secret = 'opaque-double-encoded-credential';
  const encoded = JSON.stringify(JSON.stringify({ token: secret, nested: JSON.stringify({ secret, access_token: secret }),
    columns: [{ key: 'month', label: '月份', type: 'date' }] }));
  const payload = await auditPayload({ content: encoded });
  expect(payload.request).not.toContain(secret); expect(payload.response).not.toContain(secret);
  const decoded = JSON.parse(JSON.parse(JSON.parse(payload.request).content));
  expect(decoded.token).toBe('[已擦除]');
  expect(JSON.parse(decoded.nested)).toEqual({ secret: '[已擦除]', access_token: '[已擦除]' });
  expect(decoded.columns[0].key).toBe('month');
});

test('top-level encoded JSON preserves safe columns but removes ordinary key and escaped credential names', async () => {
  const secret = 'opaque-root-json-credential';
  const value = '{"to\\u006ben":"' + secret + '","key":"' + secret + '","columns":[{"key":"amount","label":"金额","type":"money"}]}';
  const payload = await auditPayload(value);
  expect(payload.request).not.toContain(secret); expect(payload.response).not.toContain(secret);
  expect(JSON.parse(payload.request)).toEqual({ token: '[已擦除]', key: '[已擦除]', columns: [{ key: 'amount', label: '金额', type: 'money' }] });
});

test.each([
  '{"token":"opaque-broken-credential',
  'wrapper {"secret":{"nested":"opaque-broken-credential"}} extra',
  '{"access_token":["opaque-broken-credential"],',
  '{"key":"opaque-broken-credential',
  '{"to\\u006ben":"opaque-broken-credential',
  'escaped \\"token\\":\\"opaque-broken-credential\\"',
])('invalid credential-bearing JSON is omitted instead of partial regex redaction: %s', async content => {
  const payload = await auditPayload({ content });
  for (const text of Object.values(payload)) {
    expect(text).not.toContain('opaque-broken-credential');
    expect(JSON.parse(text).content).toBe('[已擦除：无法安全解析的凭据文本]');
  }
});

test('only a bounded genuine columns descriptor may retain key', async () => {
  const payload = await auditPayload({ key: 'opaque-key-secret',
    columns: [{ key: 'amount', label: '金额', type: 'money' }, { key: 'opaque-key-secret', label: '伪装', type: 'money', token: 'opaque-token-secret' }],
    nested: { columns: [{ key: 'count', label: '笔数', type: 'number' }], key: 'opaque-key-secret' } });
  expect(payload.request).not.toContain('opaque-key-secret'); expect(payload.request).not.toContain('opaque-token-secret');
  const value = JSON.parse(payload.request);
  expect(value.columns[0].key).toBe('amount'); expect(value.nested.columns[0].key).toBe('count');
  expect(value.columns[1].key).toBe('[已擦除]'); expect(value.key).toBe('[已擦除]');
});

test('known credentials inside encoded column labels still receive generic text redaction', async () => {
  const payload = await auditPayload({ content: JSON.stringify({ columns: [
    { key: 'amount', label: 'Bearer opaque-label-credential', type: 'money' },
  ] }) });
  expect(payload.request).not.toContain('opaque-label-credential'); expect(payload.response).not.toContain('opaque-label-credential');
  const decoded = JSON.parse(JSON.parse(payload.request).content);
  expect(decoded.columns[0].label).toBe('Bearer [redacted]');
});

test('oversized credential payloads are scrubbed before the bounded preview is produced', async () => {
  const payload = await auditPayload({ round: 2, messages: [{ role: 'tool', content: JSON.stringify({ token: 'opaque-cap-secret', text: '中'.repeat(50000) }) }] });
  expect(payload.request).not.toContain('opaque-cap-secret'); expect(payload.response).not.toContain('opaque-cap-secret');
  expect(Buffer.byteLength(payload.request)).toBeLessThanOrEqual(64 * 1024);
  expect(JSON.parse(payload.request)).toMatchObject({ truncated: true, summary: { round: 2, messageCount: 1 } });
});
