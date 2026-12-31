/**
 * Meridian G10 Macro — Cross-Sectional G10 Currency-Strength Factor & Signal Engine.
 *
 * Computes relative strength across the 7 liquid G10 currencies (`USD`, `EUR`, `GBP`, `JPY`,
 * `AUD`, `CAD`, `CHF`) from volatility-normalized `15m` & `1h` EMA momentum, gated by:
 *   - Kaufman Efficiency Ratio `ER >= 0.20` (anti-chop regime filter)
 *   - Tight spread filter `spreadBps <= 3.5 bps`
 *   - Wilder `RSI(14)` exhaustion guard (blocks chasing overbought/oversold spikes)
 *   - G10 overnight policy rate carry table (for Wednesday 3x tom-next swap guard)
 */

import { CORE_G10_CURRENCIES, LIQUID_G10_MAJORS } from './feeds.mjs';

/** Approximate G10 benchmark policy rates (% annualized) for tom-next carry estimation. */
export const POLICY_RATE_ANNUAL_PCT = Object.freeze({
  USD: 4.35,
  GBP: 4.75,
  AUD: 4.35,
  CAD: 3.25,
  EUR: 3.00,
  CHF: 0.50,
  JPY: 0.25,
  NZD: 4.25,
  MXN: 10.00,
});

const BROKER_SWAP_HAIRCUT_PCT = 0.55;

export const DEFAULT_SIGNAL_CONFIG = Object.freeze({
  maxSpreadBps: 2.2,              // v3.0 tight live spread gate (<= 2.2 bps across G10 majors & top crosses)
  holdMaxSpreadBps: 3.2,          // hold spread ceiling for open runners
  maxDivergenceBps: 25,
  maxFlashBarAtrMultiple: 3.6,
  minEfficiencyRatio: 0.34,       // v3.0 Kaufman Efficiency ER >= 0.34
  runnerEfficiencyRatio: 0.42,    // ER >= 0.42 strong macro runner threshold across sessions
  minConviction: 0.36,
  rsiLongMax: 74,
  rsiShortMin: 26,
});

/** Estimates net annualized carry (% of notional) after typical tom-next financing spread. */
export function estimateNetCarryAnnualPct(base, quote, directionSign) {
  const rBase = POLICY_RATE_ANNUAL_PCT[base] ?? 3.0;
  const rQuote = POLICY_RATE_ANNUAL_PCT[quote] ?? 3.0;
  const rawDiff = directionSign >= 0 ? (rBase - rQuote) : (rQuote - rBase);
  return rawDiff - BROKER_SWAP_HAIRCUT_PCT;
}

/** Standard exponential moving average over numeric series. */
export function computeEma(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i += 1) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

/** Average True Range expressed as a fraction of the latest close (`ATR / close`). */
export function computeAtrFraction(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < 3) return 0.0012;
  const trs = [];
  const start = Math.max(1, bars.length - period * 2);
  for (let i = start; i < bars.length; i += 1) {
    const cur = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose),
    );
    trs.push(tr);
  }
  if (trs.length === 0) return 0.0012;
  const atr = computeEma(trs, Math.min(period, trs.length));
  const lastClose = bars[bars.length - 1].close;
  if (!(lastClose > 0) || !Number.isFinite(atr)) return 0.0012;
  return Math.max(0.00025, atr / lastClose);
}

/** Kaufman Efficiency Ratio `|net displacement| / sum(|step changes|)` in `[0, 1]`. */
export function computeKaufmanEfficiencyRatio(closes, lookback = 16) {
  if (!Array.isArray(closes) || closes.length < 4) return 0;
  const n = Math.min(lookback, closes.length - 1);
  const endIdx = closes.length - 1;
  const startIdx = endIdx - n;
  const netMove = Math.abs(closes[endIdx] - closes[startIdx]);
  let pathLength = 0;
  for (let i = startIdx + 1; i <= endIdx; i += 1) {
    pathLength += Math.abs(closes[i] - closes[i - 1]);
  }
  if (!(pathLength > 0)) return 0;
  return Math.min(1, netMove / pathLength);
}

/** Wilder smoothed Relative Strength Index `RSI(period)` in `[0, 100]`. */
export function computeWilderRsi(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return 50;
  let avgGain = 0;
  let avgLoss = 0;
  const seedStart = Math.max(1, closes.length - period * 2);
  const seedEnd = Math.min(closes.length - 1, seedStart + period - 1);
  const count = seedEnd - seedStart + 1;
  for (let i = seedStart; i <= seedEnd; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= count;
  avgLoss /= count;

  for (let i = seedEnd + 1; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss <= 1e-12) return avgGain <= 1e-12 ? 50 : 99;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function clamp(val, lo, hi) {
  return Math.max(lo, Math.min(hi, val));
}

function computeHorizonTrendZ(bars, fastPeriod, slowPeriod, slopeLookback) {
  if (!Array.isArray(bars) || bars.length < Math.max(slowPeriod, slopeLookback + 2)) {
    return { trendZ: 0, atrFrac: 0.0015, er: 0, rsi: 50, emaSign: 0 };
  }
  const closes = bars.map((b) => b.close);
  const lastClose = closes[closes.length - 1];
  const atrFrac = computeAtrFraction(bars, 14);
  const emaFast = computeEma(closes.slice(-slowPeriod * 2), fastPeriod);
  const emaSlow = computeEma(closes.slice(-slowPeriod * 2), slowPeriod);
  const emaDiff = emaFast - emaSlow;
  const emaSign = Math.abs(emaDiff) > lastClose * 1e-6 ? Math.sign(emaDiff) : 0;
  const emaDiffZ = (emaDiff / lastClose) / atrFrac;

  const anchorIdx = Math.max(0, closes.length - 1 - slopeLookback);
  const anchorClose = closes[anchorIdx];
  const retZ = ((lastClose - anchorClose) / anchorClose) / (atrFrac * Math.sqrt(slopeLookback));

  const trendZ = clamp(0.60 * emaDiffZ + 0.40 * retZ, -3.0, 3.0);
  const er = computeKaufmanEfficiencyRatio(closes, slopeLookback);
  const rsi = computeWilderRsi(closes, 14);

  return { trendZ, atrFrac, er, rsi, emaSign };
}

/**
 * Evaluates the full G10 cross-sectional currency-strength factor model and produces
 * scored, filtered pair signals across all discovered FX instruments.
 */
export function evaluateG10Signals(marketSnapshot, config = {}) {
  const cfg = { ...DEFAULT_SIGNAL_CONFIG, ...config };
  const pairDiagnostics = new Map();

  // 1. Compute per-pair multi-horizon features (`15m` + `1h`)
  const strengthAccum = new Map(CORE_G10_CURRENCIES.map((c) => [c, { sum: 0, weight: 0 }]));

  for (const [pair, snap] of marketSnapshot.quotesByPair.entries()) {
    const { base, quote, bars15m, bars1h, spreadBps, mid } = snap;
    const h15 = computeHorizonTrendZ(bars15m, 8, 24, 16);
    const h1 = bars1h.length >= 18
      ? computeHorizonTrendZ(bars1h, 6, 18, 12)
      : { trendZ: h15.trendZ, atrFrac: h15.atrFrac * 1.8, er: h15.er, rsi: h15.rsi };

    // Damping when 15m and 1h disagree in sign to suppress counter-trend whipsaws
    const sameSign = h15.trendZ * h1.trendZ >= 0;
    const rawPairZ = 0.56 * h15.trendZ + 0.44 * h1.trendZ;
    const pairTrendZ = sameSign ? rawPairZ : rawPairZ * 0.52;
    const efficiencyRatio = 0.65 * h15.er + 0.35 * h1.er;

    const isG10Pair = CORE_G10_CURRENCIES.includes(base) && CORE_G10_CURRENCIES.includes(quote);
    if (isG10Pair && bars15m.length >= 24) {
      const spreadWeight = 1 / (1 + Math.max(0, spreadBps) / 4);
      const bRec = strengthAccum.get(base);
      const qRec = strengthAccum.get(quote);
      bRec.sum += spreadWeight * pairTrendZ;
      bRec.weight += spreadWeight;
      qRec.sum -= spreadWeight * pairTrendZ;
      qRec.weight += spreadWeight;
    }

    pairDiagnostics.set(pair, {
      pair,
      base,
      quote,
      mid,
      isG10Pair,
      isLiquidMajor: LIQUID_G10_MAJORS.includes(pair),
      bars15mCount: bars15m.length,
      bars1hCount: bars1h.length,
      z15m: h15.trendZ,
      z1h: h1.trendZ,
      emaSign15m: h15.emaSign,
      emaSign1h: h1.emaSign,
      pairTrendZ,
      atrFrac15m: h15.atrFrac,
      atrFrac1h: h1.atrFrac,
      er15m: h15.er,
      er1h: h1.er,
      efficiencyRatio,
      rsi15m: h15.rsi,
      rsi1h: h1.rsi,
    });
  }

  // 2. Mean-center G10 currency-strength factor scores so sum_{c in G10} S_c === 0
  const rawStrength = new Map();
  let totalStrength = 0;
  for (const ccy of CORE_G10_CURRENCIES) {
    const rec = strengthAccum.get(ccy);
    const val = rec.weight > 0 ? rec.sum / rec.weight : 0;
    rawStrength.set(ccy, val);
    totalStrength += val;
  }
  const meanStrength = totalStrength / CORE_G10_CURRENCIES.length;
  const currencyStrength = {};
  for (const ccy of CORE_G10_CURRENCIES) {
    currencyStrength[ccy] = Number((rawStrength.get(ccy) - meanStrength).toFixed(6));
  }

  const rankedCurrencies = [...CORE_G10_CURRENCIES].sort(
    (a, b) => currencyStrength[b] - currencyStrength[a],
  );
  const rankIndexByCcy = new Map(rankedCurrencies.map((ccy, idx) => [ccy, idx + 1]));

  // 3. Score every instrument symbol combining cross-sectional currency strength + pair trend
  const signalsBySymbol = new Map();
  const bestSignalByPair = new Map();

  for (const [symbol, snap] of marketSnapshot.quotesBySymbol.entries()) {
    const diag = pairDiagnostics.get(snap.pair);
    if (!diag) continue;

    const sBase = currencyStrength[snap.base] ?? 0;
    const sQuote = currencyStrength[snap.quote] ?? 0;
    const csDiff = diag.isG10Pair ? (sBase - sQuote) : diag.pairTrendZ;

    const compositeZ = 0.55 * csDiff + 0.45 * diag.pairTrendZ;
    const direction = compositeZ >= 0 ? 1 : -1;

    // Anti-chasing RSI exhaustion taper & hard guard
    let rsiExhausted = false;
    let rsiTaper = 1.0;
    if (direction > 0) {
      if (diag.rsi15m > cfg.rsiLongMax || (diag.rsi15m > 69 && diag.rsi1h > 72)) {
        rsiExhausted = true;
      } else if (diag.rsi15m > 65) {
        rsiTaper = clamp(1 - (diag.rsi15m - 65) / 16, 0.45, 1.0);
      }
    } else if (diag.rsi15m < cfg.rsiShortMin || (diag.rsi15m < 31 && diag.rsi1h < 28)) {
      rsiExhausted = true;
    } else if (diag.rsi15m < 35) {
      rsiTaper = clamp(1 - (35 - diag.rsi15m) / 16, 0.45, 1.0);
    }

    const erBoost = 0.65 + 0.70 * diag.efficiencyRatio;
    const netCarryAnnualPct = estimateNetCarryAnnualPct(snap.base, snap.quote, direction);
    // Gentle carry quality tilt (+3% boost for positive carry, -3% drag for steep negative carry)
    const carryTilt = clamp(1 + netCarryAnnualPct * 0.012, 0.94, 1.06);
    const baseRank = rankIndexByCcy.get(snap.base) ?? 4;
    const quoteRank = rankIndexByCcy.get(snap.quote) ?? 4;
    const rankGap = Math.abs(baseRank - quoteRank);
    // Cross-sectional dispersion bonus when pairing top-tier strongest vs weakest G10 currencies
    const dispersionTilt = diag.isG10Pair && rankGap >= 4 ? 1.08 : (rankGap <= 1 ? 0.90 : 1.0);
    const conviction = Math.abs(compositeZ) * erBoost * rsiTaper * carryTilt * dispersionTilt;
    const spreadOk = snap.spreadBps <= cfg.maxSpreadBps;
    const holdSpreadOk = snap.spreadBps <= cfg.holdMaxSpreadBps;
    const erOk = diag.efficiencyRatio >= cfg.minEfficiencyRatio;
    const hasHistory = diag.bars15mCount >= 24;
    const divergenceOk = (snap.divergenceBps ?? 0) <= cfg.maxDivergenceBps;

    const tipBar = snap.bars15m?.[snap.bars15m.length - 1];
    const tipRangeFrac = tipBar && tipBar.close > 0 ? (tipBar.high - tipBar.low) / tipBar.close : 0;
    const flashSpikeOk = tipRangeFrac <= cfg.maxFlashBarAtrMultiple * diag.atrFrac15m;
    const emaAligned =
      diag.emaSign15m !== 0 &&
      diag.emaSign15m === diag.emaSign1h &&
      diag.emaSign15m === direction;

    const entryEligible = Boolean(
      diag.isLiquidMajor &&
      hasHistory &&
      spreadOk &&
      erOk &&
      emaAligned &&
      divergenceOk &&
      flashSpikeOk &&
      !rsiExhausted &&
      conviction >= cfg.minConviction,
    );

    const sig = {
      symbol,
      pair: snap.pair,
      base: snap.base,
      quote: snap.quote,
      venue: snap.venue,
      mid: snap.mid,
      unitValueUsd: snap.unitValueUsd,
      spreadBps: snap.spreadBps,
      direction, // +1 = LONG base / SHORT quote, -1 = SHORT base / LONG quote
      conviction,
      compositeZ,
      csDiff,
      pairTrendZ: diag.pairTrendZ,
      efficiencyRatio: diag.efficiencyRatio,
      isStrongRunner: diag.efficiencyRatio >= cfg.runnerEfficiencyRatio,
      emaAligned,
      rsi15m: diag.rsi15m,
      rsi1h: diag.rsi1h,
      atrFrac15m: diag.atrFrac15m,
      netCarryAnnualPct,
      baseRank,
      quoteRank,
      rankGap,
      isG10Pair: diag.isG10Pair,
      isLiquidMajor: diag.isLiquidMajor,
      hasHistory,
      spreadOk,
      holdSpreadOk,
      erOk,
      rsiExhausted,
      entryEligible,
    };

    signalsBySymbol.set(symbol, sig);

    // Preferred venue selection per underlying pair:
    // Prefer MASSIVE_FX for interbank liquidity unless KRAKEN has significantly tighter spread (by >= 0.35 bps)
    const prev = bestSignalByPair.get(snap.pair);
    if (!prev) {
      bestSignalByPair.set(snap.pair, sig);
    } else {
      const scoreVenue = (s) =>
        (s.entryEligible ? 100 : 0) -
        s.spreadBps +
        (s.venue === 'MASSIVE_FX' ? 0.35 : 0);
      if (scoreVenue(sig) > scoreVenue(prev)) {
        bestSignalByPair.set(snap.pair, sig);
      }
    }
  }

  return {
    currencyStrength,
    rankedCurrencies,
    strongestCurrency: rankedCurrencies[0],
    weakestCurrency: rankedCurrencies[rankedCurrencies.length - 1],
    signalsBySymbol,
    bestSignalByPair,
  };
}
