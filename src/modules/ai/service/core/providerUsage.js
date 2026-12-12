const TOKEN_FIELDS = Object.freeze({
  prompt_tokens: ['prompt_tokens', 'promptTokens', 'input_tokens', 'inputTokens'],
  completion_tokens: ['completion_tokens', 'completionTokens', 'output_tokens', 'outputTokens'],
  total_tokens: ['total_tokens', 'totalTokens'],
  cached_tokens: ['prompt_tokens_details.cached_tokens', 'input_tokens_details.cached_tokens', 'prompt_cache_hit_tokens',
    'cached_tokens', 'cachedTokens', 'derived.cachedTokens'],
  reasoning_tokens: ['completion_tokens_details.reasoning_tokens', 'output_tokens_details.reasoning_tokens', 'reasoning_tokens', 'reasoningTokens'],
});
const TOKEN_COUNT_LIMIT = 1e12;

function observedCount(value) {
  const count = typeof value === 'string' && /^[0-9]{1,13}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(count) && count >= 0 && count <= TOKEN_COUNT_LIMIT ? count : null;
}

function auditProviderUsage(raw) {
  const allowed = {};
  for (const path of Object.values(TOKEN_FIELDS).flat()) {
    const [key, child] = path.split('.');
    const count = observedCount(child ? raw?.[key]?.[child] : raw?.[key]);
    if (count === null) continue;
    if (child) (allowed[key] ||= {})[child] = count;
    else allowed[key] = count;
  }
  if (!Object.keys(allowed).length) return null;
  const usage = normalizeProviderUsage(allowed);
  if (usage.prompt_tokens > 0 && usage.cached_tokens !== null) allowed.derived = {
    cachedTokens: usage.cached_tokens, uncachedPromptTokens: usage.prompt_tokens - usage.cached_tokens,
    cacheHitRatio: Number((usage.cached_tokens / usage.prompt_tokens).toFixed(4)),
  };
  return allowed;
}

function normalizeProviderUsage(raw) {
  const usage = Object.fromEntries(Object.entries(TOKEN_FIELDS).map(([name, paths]) => [name,
    paths.map(path => observedCount(path.split('.').reduce((node, key) => node?.[key], raw)))
      .find(value => value !== null) ?? null]));
  if (usage.cached_tokens !== null && usage.prompt_tokens !== null) usage.cached_tokens = Math.min(usage.cached_tokens, usage.prompt_tokens);
  if (usage.reasoning_tokens !== null && usage.completion_tokens !== null) usage.reasoning_tokens = Math.min(usage.reasoning_tokens, usage.completion_tokens);
  if (usage.total_tokens === null && usage.prompt_tokens !== null && usage.completion_tokens !== null)
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  return usage;
}

function accumulateProviderUsage(target, raw) {
  const usage = normalizeProviderUsage(raw);
  const first = target.reported_calls == null;
  for (const name of Object.keys(TOKEN_FIELDS)) {
    if (first) target[name] = usage[name];
    else if (usage[name] !== null) target[name] = (target[name] ?? 0) + usage[name];
  }
  target.reported_calls = (target.reported_calls || 0) + Number(usage.total_tokens !== null);
  target.unreported_calls = (target.unreported_calls || 0) + Number(usage.total_tokens === null);
  return usage.total_tokens ?? ((usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0));
}

module.exports = { TOKEN_FIELDS, TOKEN_COUNT_LIMIT, auditProviderUsage, normalizeProviderUsage, accumulateProviderUsage };
