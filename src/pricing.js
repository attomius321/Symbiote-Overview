// API prices, to turn token counts into what the same usage would cost on the Claude API.
// On a Claude subscription this is an estimate of value, not what you pay.
//
// Dollars per million tokens. Cache writes cost 1.25x input (5-minute) and 2x input (1-hour) unless a
// model sets its own. Override or add models in config.json under "prices", same shape.
// Source: Anthropic's published rates as of 2026-11-03.
export const PRICES_AS_OF = '2026-11-03';

export const DEFAULT_PRICES = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, fastMultiplier: 2 },
  'claude-mythos-5-2': { input: 8, output: 40, cacheRead: 0.2, fastMultiplier: 2 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-mythos-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-mythos-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, fastMultiplier: 2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, fastMultiplier: 2 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-1': { input: 15, output: 75, cacheRead: 1.5 },
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-3-7-sonnet': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    // Prompts over 100K tokens are billed at a higher rate.
    long: { threshold: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 },
  },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08 },
};

/** Dollars per 1,000 web searches (server tool). */
export const WEB_SEARCH_PER_1K = 10;

/** Token counts, in this order everywhere they are stored as an array. */
export const TOKEN_FIELDS = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'webSearches'];

export function emptyTokens() {
  return [0, 0, 0, 0, 0, 0];
}

export function addTokens(into, add) {
  for (let i = 0; i < TOKEN_FIELDS.length; i++) into[i] += add[i] ?? 0;
  return into;
}

/** Strips a date suffix: claude-sonnet-4-5-20250929 -> claude-sonnet-4-5. */
export function baseModelId(model) {
  return String(model).replace(/-\d{8}$/, '').replace(/@\d{8}$/, '');
}

/** The usage line's tokens as an array in TOKEN_FIELDS order. */
export function tokensFromUsage(u) {
  const write = u.cache_creation_input_tokens ?? 0;
  let w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  let w5m = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  // Older logs give only the total: treat it as 5-minute writes, the API's default.
  if (w1h + w5m === 0 && write > 0) w5m = write;
  return [
    u.input_tokens ?? 0,
    u.output_tokens ?? 0,
    w5m,
    w1h,
    u.cache_read_input_tokens ?? 0,
    u.server_tool_use?.web_search_requests ?? 0,
  ];
}

/**
 * The key a message's tokens are stored under: the model, plus "@fast" for fast mode and "@long" for a
 * prompt over the model's long-context threshold. Each key has one price.
 */
export function priceKey(model, usage, prices = DEFAULT_PRICES) {
  const base = baseModelId(model);
  if (usage?.speed === 'fast') return `${base}@fast`;
  const long = prices[base]?.long;
  if (long) {
    const prompt =
      (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0);
    if (prompt > long.threshold) return `${base}@long`;
  }
  return base;
}

/** Merges the user's price overrides over the defaults. */
export function mergePrices(overrides = {}) {
  return { ...DEFAULT_PRICES, ...overrides };
}

/** Per-million rates for a price key, or null if the model is unknown. */
export function ratesFor(key, prices = DEFAULT_PRICES) {
  const [base, variant] = key.split('@');
  const p = prices[base];
  if (!p) return null;
  let r = { input: p.input, output: p.output, cacheRead: p.cacheRead ?? p.input * 0.1 };
  let write5m = p.cacheWrite5m;
  let write1h = p.cacheWrite1h;
  if (variant === 'long' && p.long) {
    r = { input: p.long.input, output: p.long.output, cacheRead: p.long.cacheRead ?? p.long.input * 0.1 };
    write5m = undefined;
    write1h = undefined;
  }
  r.cacheWrite5m = write5m ?? r.input * 1.25;
  r.cacheWrite1h = write1h ?? r.input * 2;
  if (variant === 'fast') {
    const m = p.fastMultiplier ?? 1;
    for (const k of Object.keys(r)) r[k] *= m;
  }
  return r;
}

/** Dollars for a token array under a price key; null when the model has no price. */
export function costOf(key, t, prices = DEFAULT_PRICES) {
  const r = ratesFor(key, prices);
  if (!r) return null;
  return (
    (t[0] * r.input + t[1] * r.output + t[2] * r.cacheWrite5m + t[3] * r.cacheWrite1h + t[4] * r.cacheRead) / 1e6 +
    (t[5] * WEB_SEARCH_PER_1K) / 1000
  );
}
