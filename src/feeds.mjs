/**
 * Meridian G10 Macro — Zero-Cold-Start Multi-Pair FX Data Feeds & Exact Cross-Pair USD Conversion.
 *
 * Architecture:
 *   1. Batch Kraken public `Ticker` (`assetVersion=1`) for real-time top-of-book bid/ask/spreadBps.
 *   2. Kraken public `OHLC` (`15m` & `1h`) for immediate >= 48-bar history on G10 majors & crosses.
 *   3. Yahoo Finance interbank FX chart fallback (`<BASE><QUOTE>=X`) + triangular cross-rate synthesis
 *      for `.MASSIVE_FX` pairs when Kraken has no direct listing or wide spot-fiat off-hour books.
 *   4. Universal USD unit-value conversion (`unitValueUsd`) supporting:
 *      - `quote === "USD"` (`EUR-USD`, `GBP-USD`, `AUD-USD`) -> `price`
 *      - `base === "USD"` (`USD-CAD`, `USD-CHF`, `USD-JPY`, `USD-MXN`) -> `1.0`
 *      - Cross pairs (`EUR-JPY`, `EUR-GBP`, `GBP-JPY`, `AUD-CAD`, etc.) -> base currency's USD rate (`EUR/USD`).
 */

export const CORE_G10_CURRENCIES = Object.freeze(['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'CHF']);

/** Liquid G10 FX pairs eligible for Meridian London-NY FX (v3.0) high-conviction leaders. */
export const LIQUID_G10_MAJORS = Object.freeze([
  'EUR-USD',
  'GBP-USD',
  'AUD-USD',
  'USD-JPY',
  'USD-CAD',
  'USD-CHF',
  'EUR-JPY',
  'EUR-GBP',
]);

export const DEFAULT_G10_PAIRS = Object.freeze([
  'EUR-USD',
  'GBP-USD',
  'AUD-USD',
  'USD-CAD',
  'USD-CHF',
  'USD-JPY',
  'EUR-JPY',
  'EUR-GBP',
]);

const KRAKEN_SUPPORTED_PAIRS = new Set([
  'EUR-USD',
  'GBP-USD',
  'AUD-USD',
  'USD-CAD',
  'USD-CHF',
  'USD-JPY',
  'EUR-JPY',
  'EUR-GBP',
]);

const OHLC_15M_TTL_MS = 180_000; // 3 minutes
const OHLC_1H_TTL_MS = 600_000;  // 10 minutes
const TARGET_BAR_COUNT = 64;     // >= 48 bars guaranteed immediately on startup

/** Parses `EUR-USD.KRAKEN` or `EUR-JPY.MASSIVE_FX` into `{ pair, base, quote, venue }`. */
export function parseFxSymbol(symbol) {
  const raw = String(symbol || '').trim().toUpperCase();
  const [pairPart, venuePart = ''] = raw.split('.');
  const [base = '', quote = ''] = pairPart.split('-');
  if (!/^[A-Z]{3}$/.test(base) || !/^[A-Z]{3}$/.test(quote)) {
    throw new Error(`Invalid FX symbol format: ${symbol}`);
  }
  return {
    symbol: raw,
    pair: `${base}-${quote}`,
    base,
    quote,
    venue: venuePart || 'UNKNOWN',
  };
}

/** Parses optional `REFERENCE_PRICES` env string (`{"EUR-USD":1.07}` or `EUR-USD=1.07,USD-JPY=161.8`). */
export function parseReferencePrices(raw = process.env.REFERENCE_PRICES) {
  const out = new Map();
  const trimmed = String(raw || '').trim();
  if (!trimmed) return out;
  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed);
    for (const [k, v] of Object.entries(obj)) {
      const num = Number(v);
      if (Number.isFinite(num) && num > 0) out.set(k.trim().toUpperCase(), num);
    }
    return out;
  }
  for (const token of trimmed.split(',')) {
    const [k, v] = token.split('=');
    const num = Number(v);
    if (k?.trim() && Number.isFinite(num) && num > 0) {
      out.set(k.trim().toUpperCase(), num);
    }
  }
  return out;
}

/**
 * Builds a currency -> USD exchange rate table (`1 unit of CCY in USD`) from a pair-price map.
 * Supports direct `<CCY>-USD`, inverse `USD-<CCY>`, and multi-hop cross inference (`EUR-JPY` -> `JPY`).
 */
export function buildUsdRateTable(pairPrices) {
  const usdPerCcy = new Map([['USD', 1.0]]);
  const entries = [];

  const iterable = pairPrices instanceof Map ? pairPrices.entries() : Object.entries(pairPrices || {});
  for (const [key, val] of iterable) {
    const price = typeof val === 'number' ? val : Number(val?.mid ?? val?.price ?? val);
    if (!Number.isFinite(price) || price <= 0) continue;
    try {
      const { base, quote } = parseFxSymbol(key);
      entries.push({ base, quote, price });
    } catch {
      // Ignore non-FX keys
    }
  }

  // Pass 1: Direct USD legs (`EUR-USD` => EUR = price; `USD-CAD` => CAD = 1 / price)
  for (const { base, quote, price } of entries) {
    if (quote === 'USD' && !usdPerCcy.has(base)) {
      usdPerCcy.set(base, price);
    } else if (base === 'USD' && !usdPerCcy.has(quote)) {
      usdPerCcy.set(quote, 1 / price);
    }
  }

  // Pass 2 & 3: Propagate across crosses (`BASE-QUOTE` price = BASE_in_USD / QUOTE_in_USD)
  for (let hop = 0; hop < 2; hop += 1) {
    for (const { base, quote, price } of entries) {
      if (!usdPerCcy.has(base) && usdPerCcy.has(quote)) {
        usdPerCcy.set(base, price * usdPerCcy.get(quote));
      } else if (!usdPerCcy.has(quote) && usdPerCcy.has(base)) {
        usdPerCcy.set(quote, usdPerCcy.get(base) / price);
      }
    }
  }

  return usdPerCcy;
}

/**
 * Computes what 1 unit of `symbol`'s base currency (`qty = 1`) is worth in US dollars:
 *   - `quote === 'USD'` (e.g. `EUR-USD`) -> `price`
 *   - `base === 'USD'` (e.g. `USD-CAD`, `USD-JPY`) -> `1.0`
 *   - Cross pair (e.g. `EUR-JPY`, `EUR-GBP`) -> base currency's USD rate (`EUR/USD`),
 *     or `price * quoteUsdRate` when derived from quote leg.
 */
export function unitValueUsd(symbol, price, usdRates = null) {
  const { base, quote } = parseFxSymbol(symbol);
  if (quote === 'USD') {
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Valid positive price required for USD-quoted pair ${symbol}`);
    }
    return price;
  }
  if (base === 'USD') {
    return 1.0;
  }

  const table = usdRates instanceof Map ? usdRates : buildUsdRateTable(usdRates || {});
  const baseUsd = table.get(base);
  if (Number.isFinite(baseUsd) && baseUsd > 0) {
    return baseUsd;
  }
  const quoteUsd = table.get(quote);
  if (Number.isFinite(quoteUsd) && quoteUsd > 0 && Number.isFinite(price) && price > 0) {
    return price * quoteUsd;
  }
  throw new Error(`Cannot resolve USD notional conversion for cross pair ${symbol} (${base}/${quote})`);
}

/** Alias for `unitValueUsd`: exact USD value of `1` base-currency unit across XXX-USD, USD-YYY, and crosses. */
export const pairUsdPerUnit = unitValueUsd;

/** Converts a signed base-currency `qty` into signed USD notional, preferring venue `market_value` when consistent. */
export function qtyToUsd(symbol, signedQty, midPrice, usdRates = null, venueMarketValue = null) {
  const q = Number(signedQty || 0);
  if (!Number.isFinite(q) || q === 0) return 0;
  const unitUsd = pairUsdPerUnit(symbol, midPrice, usdRates);
  const computedUsd = q * unitUsd;
  const mv = Number(venueMarketValue);
  if (
    venueMarketValue !== null &&
    venueMarketValue !== undefined &&
    Number.isFinite(mv) &&
    Math.abs(mv) > 0 &&
    Math.sign(mv) === Math.sign(q)
  ) {
    const relDiff = Math.abs(mv - computedUsd) / Math.max(1, Math.abs(computedUsd));
    if (relDiff <= 0.03) return mv;
  }
  return computedUsd;
}

/** Converts a positive target USD notional into base-currency `qty` (`usdAmount / pairUsdPerUnit`). */
export function usdToRawQty(symbol, usdAmount, midPrice, usdRates = null) {
  const usd = Math.abs(Number(usdAmount || 0));
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  const unitUsd = pairUsdPerUnit(symbol, midPrice, usdRates);
  return usd / unitUsd;
}

async function defaultFetchJson(url, timeoutMs = 15_000) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          accept: 'application/json',
          'user-agent': 'MeridianG10Macro/1.0',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} fetching ${url}`);
        err.status = res.status;
        if (attempt < 3 && (res.status === 429 || res.status >= 500)) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
          continue;
        }
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < 3 && (!err.status || err.status === 429 || err.status >= 500)) {
        await new Promise((r) => setTimeout(r, 350 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Fetches real-time Kraken top-of-book bid/ask/mid/spreadBps for all supported G10 pairs in 1 request. */
export async function fetchKrakenBatchTickers(pairs, fetchJsonFn = defaultFetchJson) {
  const targetPairs = [...new Set(pairs.filter((p) => KRAKEN_SUPPORTED_PAIRS.has(p)))];
  const out = new Map();
  if (targetPairs.length === 0) return out;

  const query = targetPairs.map((p) => p.replace('-', '')).join(',');
  const doc = await fetchJsonFn(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc?.result) {
    throw new Error(`Kraken Ticker error: ${(doc?.error || []).join(', ') || 'empty result'}`);
  }

  for (const pair of targetPairs) {
    const slashKey = pair.replace('-', '/');
    const row = doc.result[slashKey] ?? doc.result[pair.replace('-', '')];
    const ask = Number(row?.a?.[0]);
    const bid = Number(row?.b?.[0]);
    if (Number.isFinite(ask) && Number.isFinite(bid) && ask > 0 && bid > 0 && ask >= bid) {
      const mid = (ask + bid) / 2;
      const spreadBps = ((ask - bid) / mid) * 10_000;
      out.set(pair, {
        pair,
        bid,
        ask,
        mid,
        spreadBps,
        source: 'kraken_ticker',
      });
    }
  }
  return out;
}

/** Fetches >= 48 OHLC bars (`interval` = 15 or 60 minutes) from Kraken public OHLC. */
export async function fetchKrakenOhlc(pair, intervalMin = 15, fetchJsonFn = defaultFetchJson) {
  const compact = pair.replace('-', '');
  const slash = pair.replace('-', '/');
  const doc = await fetchJsonFn(
    `https://api.kraken.com/0/public/OHLC?assetVersion=1&interval=${intervalMin}&pair=${compact}`,
  );
  if (!doc?.result) {
    throw new Error(`Kraken OHLC error (${pair} ${intervalMin}m): ${(doc?.error || []).join(', ')}`);
  }
  const key = Object.keys(doc.result).find((k) => k !== 'last' && (k === slash || k.includes(compact)))
    ?? Object.keys(doc.result).find((k) => k !== 'last');
  const rows = Array.isArray(doc.result[key]) ? doc.result[key] : [];
  const bars = [];
  for (const r of rows.slice(-TARGET_BAR_COUNT)) {
    const timeSec = Number(r[0]);
    const open = Number(r[1]);
    const high = Number(r[2]);
    const low = Number(r[3]);
    const close = Number(r[4]);
    const volume = Number(r[6] ?? 0);
    if (open > 0 && high > 0 && low > 0 && close > 0) {
      bars.push({ t: timeSec * 1000, open, high, low, close, volume });
    }
  }
  return bars;
}

/** Fetches interbank FX OHLC & live quote from Yahoo Finance (`EURUSD=X`, `USDJPY=X`, `EURJPY=X`, etc.). */
export async function fetchYahooFxOhlc(pair, intervalMin = 15, fetchJsonFn = defaultFetchJson) {
  const yahooSym = `${pair.replace('-', '')}=X`;
  const interval = intervalMin === 60 ? '1h' : '15m';
  const range = intervalMin === 60 ? '1mo' : '5d';
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=${interval}&range=${range}`;
  const doc = await fetchJsonFn(url);
  const result = doc?.chart?.result?.[0];
  if (!result) {
    throw new Error(`Yahoo chart empty for ${yahooSym}`);
  }
  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0] || {};
  const opens = quote.open || [];
  const highs = quote.high || [];
  const lows = quote.low || [];
  const closes = quote.close || [];

  const bars = [];
  for (let i = 0; i < timestamps.length; i += 1) {
    const c = Number(closes[i]);
    if (!Number.isFinite(c) || c <= 0) continue;
    const o = Number.isFinite(Number(opens[i])) && Number(opens[i]) > 0 ? Number(opens[i]) : c;
    const h = Number.isFinite(Number(highs[i])) && Number(highs[i]) > 0 ? Number(highs[i]) : Math.max(o, c);
    const l = Number.isFinite(Number(lows[i])) && Number(lows[i]) > 0 ? Number(lows[i]) : Math.min(o, c);
    bars.push({ t: Number(timestamps[i]) * 1000, open: o, high: h, low: l, close: c, volume: 0 });
  }
  const trimmed = bars.slice(-TARGET_BAR_COUNT);
  const metaPrice = Number(result.meta?.regularMarketPrice);
  const lastClose = trimmed.length > 0 ? trimmed[trimmed.length - 1].close : null;
  const mid = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : lastClose;
  return { mid, bars };
}

/** Synthesizes OHLC bars for a cross pair `A-B` from USD legs (`A/B = USD_per_A / USD_per_B`). */
export function synthesizeCrossBars(base, quote, legBarsByPair) {
  const getUsdLegSeries = (ccy) => {
    if (ccy === 'USD') return { invert: false, bars: null, constantOne: true };
    if (legBarsByPair.has(`${ccy}-USD`)) return { invert: false, bars: legBarsByPair.get(`${ccy}-USD`) };
    if (legBarsByPair.has(`USD-${ccy}`)) return { invert: true, bars: legBarsByPair.get(`USD-${ccy}`) };
    return null;
  };
  const legA = getUsdLegSeries(base);
  const legB = getUsdLegSeries(quote);
  if (!legA || !legB) return [];
  const lenA = legA.constantOne ? Infinity : (legA.bars?.length ?? 0);
  const lenB = legB.constantOne ? Infinity : (legB.bars?.length ?? 0);
  const len = Math.min(lenA, lenB);
  if (!Number.isFinite(len) || len <= 0) return [];

  const out = [];
  for (let i = 0; i < len; i += 1) {
    const bA = legA.constantOne ? null : legA.bars[legA.bars.length - len + i];
    const bB = legB.constantOne ? null : legB.bars[legB.bars.length - len + i];
    const usdAOpen = legA.constantOne ? 1 : (legA.invert ? 1 / bA.open : bA.open);
    const usdAClose = legA.constantOne ? 1 : (legA.invert ? 1 / bA.close : bA.close);
    const usdAHigh = legA.constantOne ? 1 : (legA.invert ? 1 / bA.low : bA.high);
    const usdALow = legA.constantOne ? 1 : (legA.invert ? 1 / bA.high : bA.low);

    const usdBOpen = legB.constantOne ? 1 : (legB.invert ? 1 / bB.open : bB.open);
    const usdBClose = legB.constantOne ? 1 : (legB.invert ? 1 / bB.close : bB.close);
    const usdBHigh = legB.constantOne ? 1 : (legB.invert ? 1 / bB.low : bB.high);
    const usdBLow = legB.constantOne ? 1 : (legB.invert ? 1 / bB.high : bB.low);

    const open = usdAOpen / usdBOpen;
    const close = usdAClose / usdBClose;
    const high = Math.max(open, close, usdAHigh / usdBLow);
    const low = Math.min(open, close, usdALow / usdBHigh);
    out.push({
      t: (bA ?? bB).t,
      open,
      high,
      low,
      close,
      volume: 0,
    });
  }
  return out;
}

/** Measures maximum triangular cross-rate dislocation (in bps) across EUR-JPY and EUR-GBP triangles. */
export function computeTriangularDislocationBps(quotesByPair) {
  let maxBps = 0;
  const eurUsd = quotesByPair.get('EUR-USD')?.mid;
  const usdJpy = quotesByPair.get('USD-JPY')?.mid;
  const eurJpy = quotesByPair.get('EUR-JPY')?.mid;
  if (eurUsd > 0 && usdJpy > 0 && eurJpy > 0) {
    const implied = eurUsd * usdJpy;
    maxBps = Math.max(maxBps, (Math.abs(eurJpy - implied) / implied) * 10_000);
  }
  const gbpUsd = quotesByPair.get('GBP-USD')?.mid;
  const eurGbp = quotesByPair.get('EUR-GBP')?.mid;
  if (eurUsd > 0 && gbpUsd > 0 && eurGbp > 0) {
    const implied = eurUsd / gbpUsd;
    maxBps = Math.max(maxBps, (Math.abs(eurGbp - implied) / implied) * 10_000);
  }
  return Number(maxBps.toFixed(3));
}

/**
 * Keep OHLC bars stable across intra-candle 45s polls so EMA/ER/ATR never jitter tick-by-tick;
 * only append a new bar if `nowMs` has advanced by a full bar interval beyond the cached tip.
 */
function stabilizeOhlcBars(bars, liveMid, nowMs, intervalMs) {
  if (!Array.isArray(bars) || bars.length === 0) return bars;
  const last = bars[bars.length - 1];
  if (!Number.isFinite(liveMid) || liveMid <= 0) return bars;
  if (Number.isFinite(last.t) && nowMs - last.t >= intervalMs * 1.5) {
    const cloned = bars.slice(-(TARGET_BAR_COUNT - 1));
    cloned.push({
      t: nowMs,
      open: last.close,
      high: Math.max(last.close, liveMid),
      low: Math.min(last.close, liveMid),
      close: liveMid,
      volume: 0,
    });
    return cloned;
  }
  return bars;
}

/**
 * Stateful multi-venue FX Market Feed Manager with OHLC caching so cycle 1 starts with >= 48 bars
 * and subsequent cycles avoid unnecessary OHLC polling.
 */
export class FxFeedManager {
  constructor(options = {}) {
    this.fetchJson = options.fetchJson || defaultFetchJson;
    this.priceFeedUrl = options.priceFeedUrl ?? process.env.PRICE_FEED_URL?.trim() ?? '';
    this.referencePrices = options.referencePrices ?? parseReferencePrices();
    this.ohlc15mCache = new Map(); // key -> { fetchedAt, bars, source }
    this.ohlc1hCache = new Map();  // key -> { fetchedAt, bars, source }
  }

  async _getCachedOhlc(cacheKey, ttlMs, loader, nowMs) {
    const hit = (ttlMs === OHLC_15M_TTL_MS ? this.ohlc15mCache : this.ohlc1hCache).get(cacheKey);
    if (hit && nowMs - hit.fetchedAt < ttlMs && hit.bars.length >= 24) {
      return hit;
    }
    const loaded = await loader();
    const entry = { fetchedAt: nowMs, bars: loaded.bars, mid: loaded.mid ?? null, source: loaded.source };
    (ttlMs === OHLC_15M_TTL_MS ? this.ohlc15mCache : this.ohlc1hCache).set(cacheKey, entry);
    return entry;
  }

  async _fetchCustomFeedPrice(symbol, pair) {
    if (!this.priceFeedUrl) return null;
    try {
      const url = this.priceFeedUrl
        .replaceAll('{symbol}', encodeURIComponent(symbol))
        .replaceAll('{pair}', encodeURIComponent(pair));
      const doc = await this.fetchJson(url);
      const val = Number(doc?.[symbol] ?? doc?.[pair] ?? doc?.mid ?? doc?.price ?? doc?.last);
      return Number.isFinite(val) && val > 0 ? val : null;
    } catch {
      return null;
    }
  }

  /**
   * Loads synchronized quotes, `15m` & `1h` 48+ bar OHLC, and the cross-pair USD rate table
   * for all discovered `instruments` (`.KRAKEN` and `.MASSIVE_FX`).
   */
  async loadMarketSnapshot(instruments, nowMs = Date.now()) {
    const parsedInstruments = instruments.map((inst) => ({
      ...inst,
      ...parseFxSymbol(inst.symbol),
    }));

    const uniquePairs = [...new Set([
      ...DEFAULT_G10_PAIRS,
      ...parsedInstruments.map((i) => i.pair),
    ])];

    // 1. Batch Kraken Ticker for all Kraken-supported G10 pairs
    let krakenTickers = new Map();
    try {
      krakenTickers = await fetchKrakenBatchTickers(uniquePairs, this.fetchJson);
    } catch {
      krakenTickers = new Map();
    }

    // 2. Fetch / refresh 15m & 1h OHLC for pairs where Kraken book is primary or tight
    const kraken15m = new Map();
    const kraken1h = new Map();
    const yahoo15m = new Map();
    const yahoo1h = new Map();

    await mapWithConcurrency(uniquePairs, 3, async (pair) => {
      const kt = krakenTickers.get(pair);
      const needKraken = KRAKEN_SUPPORTED_PAIRS.has(pair);
      const needYahoo = !needKraken || !kt || kt.spreadBps > 3.5;

      if (needKraken) {
        try {
          const c15 = await this._getCachedOhlc(
            `kraken:15:${pair}`,
            OHLC_15M_TTL_MS,
            async () => ({ bars: await fetchKrakenOhlc(pair, 15, this.fetchJson), source: 'kraken_ohlc' }),
            nowMs,
          );
          const c1h = await this._getCachedOhlc(
            `kraken:60:${pair}`,
            OHLC_1H_TTL_MS,
            async () => ({ bars: await fetchKrakenOhlc(pair, 60, this.fetchJson), source: 'kraken_ohlc' }),
            nowMs,
          );
          kraken15m.set(pair, c15.bars);
          kraken1h.set(pair, c1h.bars);
        } catch {
          // Handled by Yahoo / cross-synthesis fallback below
        }
      }

      if (needYahoo) {
        try {
          const y15 = await this._getCachedOhlc(
            `yahoo:15:${pair}`,
            OHLC_15M_TTL_MS,
            async () => ({ ...(await fetchYahooFxOhlc(pair, 15, this.fetchJson)), source: 'yahoo_fx' }),
            nowMs,
          );
          const y1h = await this._getCachedOhlc(
            `yahoo:60:${pair}`,
            OHLC_1H_TTL_MS,
            async () => ({ ...(await fetchYahooFxOhlc(pair, 60, this.fetchJson)), source: 'yahoo_fx' }),
            nowMs,
          );
          yahoo15m.set(pair, y15);
          yahoo1h.set(pair, y1h);
        } catch {
          // Handled by triangular synthesis fallback
        }
      }
    });

    // 3. Build consolidated pair mids for cross-pair USD rate conversion
    const pairMidMap = new Map();
    for (const pair of uniquePairs) {
      const refOverride = this.referencePrices.get(pair);
      if (refOverride) {
        pairMidMap.set(pair, refOverride);
        continue;
      }
      const kt = krakenTickers.get(pair);
      const yh = yahoo15m.get(pair);
      if (kt && kt.spreadBps <= 3.5) {
        pairMidMap.set(pair, kt.mid);
      } else if (yh?.mid > 0) {
        pairMidMap.set(pair, yh.mid);
      } else if (kt?.mid > 0) {
        pairMidMap.set(pair, kt.mid);
      }
    }

    const usdRates = buildUsdRateTable(pairMidMap);

    // Complete any missing synthetic cross mid (e.g. EUR-JPY = EUR_USD / JPY_USD)
    for (const pair of uniquePairs) {
      if (!pairMidMap.has(pair)) {
        const [base, quote] = pair.split('-');
        const bUsd = usdRates.get(base);
        const qUsd = usdRates.get(quote);
        if (bUsd > 0 && qUsd > 0) {
          pairMidMap.set(pair, bUsd / qUsd);
        }
      }
    }

    // Combined 15m/1h leg bars for cross synthesis fallback
    const bestPairBars15 = new Map();
    const bestPairBars1h = new Map();
    for (const pair of uniquePairs) {
      const kt = krakenTickers.get(pair);
      if (kt && kt.spreadBps <= 3.5 && (kraken15m.get(pair)?.length ?? 0) >= 24) {
        bestPairBars15.set(pair, kraken15m.get(pair));
        bestPairBars1h.set(pair, kraken1h.get(pair) || []);
      } else if ((yahoo15m.get(pair)?.bars?.length ?? 0) >= 24) {
        bestPairBars15.set(pair, yahoo15m.get(pair).bars);
        bestPairBars1h.set(pair, yahoo1h.get(pair)?.bars || []);
      } else if ((kraken15m.get(pair)?.length ?? 0) >= 24) {
        bestPairBars15.set(pair, kraken15m.get(pair));
        bestPairBars1h.set(pair, kraken1h.get(pair) || []);
      }
    }

    // 4. Assemble per-symbol market snapshot (`EUR-USD.KRAKEN`, `USD-JPY.MASSIVE_FX`, etc.)
    const quotesBySymbol = new Map();
    const quotesByPair = new Map();

    for (const inst of parsedInstruments) {
      const { symbol, pair, base, quote, venue } = inst;
      const customPrice = await this._fetchCustomFeedPrice(symbol, pair);
      const symRef = customPrice ?? this.referencePrices.get(symbol) ?? this.referencePrices.get(pair);
      const kt = krakenTickers.get(pair);
      const yh15 = yahoo15m.get(pair);
      const yh1h = yahoo1h.get(pair);

      // Cross-source divergence check (bps) when both Kraken tight book & Yahoo interbank exist
      const divergenceBps =
        kt?.mid > 0 && kt.spreadBps <= 5.0 && yh15?.mid > 0
          ? (Math.abs(kt.mid - yh15.mid) / yh15.mid) * 10_000
          : 0;

      let mid = symRef ?? null;
      let bid = null;
      let ask = null;
      let spreadBps = null;
      let source = 'none';
      let bars15m = [];
      let bars1h = [];

      if (venue === 'KRAKEN') {
        // .KRAKEN executes against Kraken's book: always respect Kraken's true spread!
        if (kt) {
          mid = symRef ?? kt.mid;
          bid = kt.bid;
          ask = kt.ask;
          spreadBps = kt.spreadBps;
          source = 'kraken';
        }
        bars15m = kraken15m.get(pair) || yh15?.bars || [];
        bars1h = kraken1h.get(pair) || yh1h?.bars || [];
      } else {
        // .MASSIVE_FX executes against Massive FX interbank feed
        const isMajor = base === 'USD' || quote === 'USD';
        const isG10 = CORE_G10_CURRENCIES.includes(base) && CORE_G10_CURRENCIES.includes(quote);
        const utcHr = new Date(nowMs).getUTCHours();
        const inLiquidHours = utcHr >= 6 && utcHr < 21;
        if (kt && kt.spreadBps <= 2.2) {
          mid = symRef ?? kt.mid;
          bid = kt.bid;
          ask = kt.ask;
          spreadBps = kt.spreadBps;
          source = 'kraken_tight_proxy';
          bars15m = kraken15m.get(pair) || yh15?.bars || [];
          bars1h = kraken1h.get(pair) || yh1h?.bars || [];
        } else if (yh15?.mid > 0) {
          mid = symRef ?? yh15.mid;
          // Interbank FX spread estimate: ~1.3 bps for G10 majors during London/NY hours, wider off-hours
          spreadBps = !isG10 ? 4.8 : (isMajor ? (inLiquidHours ? 1.3 : 2.2) : (inLiquidHours ? 2.1 : 2.9));
          const half = (mid * spreadBps) / 20_000;
          bid = mid - half;
          ask = mid + half;
          source = 'yahoo_interbank';
          bars15m = yh15.bars || [];
          bars1h = yh1h?.bars || [];
        } else if (pairMidMap.has(pair)) {
          mid = symRef ?? pairMidMap.get(pair);
          spreadBps = !isG10 ? 5.5 : (isMajor ? 2.0 : 2.8);
          const half = (mid * spreadBps) / 20_000;
          bid = mid - half;
          ask = mid + half;
          source = 'triangular_synthesis';
          bars15m = synthesizeCrossBars(base, quote, bestPairBars15);
          bars1h = synthesizeCrossBars(base, quote, bestPairBars1h);
        }
      }

      if (!(mid > 0)) continue;

      if (bars15m.length < 24) {
        const syn15 = synthesizeCrossBars(base, quote, bestPairBars15);
        if (syn15.length >= 24) bars15m = syn15;
      }
      if (bars1h.length < 18) {
        const syn1h = synthesizeCrossBars(base, quote, bestPairBars1h);
        if (syn1h.length >= 18) bars1h = syn1h;
      }

      bars15m = stabilizeOhlcBars(bars15m, mid, nowMs, 15 * 60_000);
      bars1h = stabilizeOhlcBars(bars1h, mid, nowMs, 60 * 60_000);

      let usdUnit = null;
      try {
        usdUnit = unitValueUsd(symbol, mid, usdRates);
      } catch {
        continue;
      }

      const snap = {
        symbol,
        pair,
        base,
        quote,
        venue,
        mid,
        bid: bid ?? mid,
        ask: ask ?? mid,
        spreadBps: spreadBps ?? 2.0,
        divergenceBps,
        unitValueUsd: usdUnit,
        bars15m,
        bars1h,
        source,
      };
      quotesBySymbol.set(symbol, snap);

      // Keep tightest-spread / deepest-history snapshot per underlying `<BASE>-<QUOTE>` pair for G10 factor matrix
      const prevPairSnap = quotesByPair.get(pair);
      if (
        !prevPairSnap ||
        (snap.bars15m.length >= 24 && snap.spreadBps < prevPairSnap.spreadBps)
      ) {
        quotesByPair.set(pair, snap);
      }
    }

    return {
      asOfMs: nowMs,
      usdRates,
      quotesBySymbol,
      quotesByPair,
      maxTriangularResidualBps: computeTriangularDislocationBps(quotesByPair),
    };
  }
}
