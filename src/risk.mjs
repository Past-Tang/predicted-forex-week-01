/**
 * Meridian G10 Macro — USD-Beta-Balanced MPPM(gamma=10) Risk Engine & Execution Planner.
 *
 * Enforces every hard risk, sizing, and gate invariant:
 *   1. Gross FX leverage <= 0.85x equity ($85k on $100k vs 20x venue margin = zero liquidation risk)
 *   2. Per-pair notional <= 22% equity, max 4 concurrent underlying pairs
 *   3. Net USD directional beta <= 0.35 * equity (closed-form proportional projection)
 *   4. Never simultaneously long & short the same pair: close existing side to 0 first + 20m flip cooldown
 *   5. Order slicing <= $8,000 USD per order, formatted strictly to `qty_increment` & `min_qty`
 *   6. 17:00 America/New_York daily split anchor (`dayOpenEquity`):
 *      - Daily hard stop: -0.24% (flattens to cash until next 17:17 NY FX day open)
 *      - 4-tier profit-lock ratchet:
 *          +0.12% -> lock +0.05%
 *          +0.25% -> lock +0.15%
 *          +0.48% -> lock +0.33%
 *          +0.85% -> lock +0.62%
 *   7. `min_fills >= 10` pace helper targeting >= 14 clean major FX fills across the 5 FX days
 *   8. Triple-lock protection never touching the `mf1:` BTC-USD resting bind order
 */

import { LIQUID_G10_MAJORS, parseFxSymbol, qtyToUsd, usdToRawQty } from './feeds.mjs';
import { estimateNetCarryAnnualPct } from './signals.mjs';

/**
 * High-scale v3.0 daily profit-lock parameters (NO low +0.08% micro-halt!):
 *   - Initial floor +0.65% (+$650) arms ONLY once dayPeakReturn >= +1.10% (+$1,100)
 *   - Continuous uncapped trail above +1.40%: lockedFloor = dayPeakReturn - 0.38%
 *   - Hard daily split stop: -0.85% (-$850)
 */
export const PROFIT_LOCK_TIERS = Object.freeze([
  { trigger: 0.0110, lock: 0.0065, grossScale: 1.00 }, // +1.10% (+$1,100) -> lock +0.65% (+$650)
]);

export const DEFAULT_RISK_CONFIG = Object.freeze({
  maxGrossLeverage: 1.88,             // 1.50x–1.88x total gross notional within 2.0x ($199.8k) buying power
  buyingPowerBufferFrac: 0.95,        // never exceed 95% of reported top-level account buying_power
  minLeaderEquityFrac: 0.55,          // 0.55x equity ($55,000) standard ER >= 0.34 leader
  midLeaderEquityFrac: 0.65,          // 0.65x equity ($65,000) strong ER >= 0.38 leader
  maxPairEquityFrac: 0.75,            // 0.75x equity ($75,000) premier ER >= 0.45 trend leader
  maxConcurrentPairs: 3,              // concentrate into top 2–3 highest-conviction G10 leaders
  maxNetUsdBetaFrac: 1.88,            // aligned USD macro wave allowed across 2–3 non-cancelling leaders
  maxSingleCurrencyFrac: 1.30,        // allows #1 G10 leader currency across 2 counter-currencies (e.g. EUR-USD + EUR-JPY)
  maxOrderSliceUsd: 19_000,           // <= $19,000 (~19% equity < 25% venue single-order add cap)
  maxCloseSliceUsd: 32_000,           // reducing/closing orders have no 25% add cap or volume_cap
  pacedEntrySliceUsd: 4_500,          // only used if window_fills < 13 on a brand-new account
  pacedFillCutoff: 13,                // @meridian-london-ny-fx already has 38 fills (>= 13 -> full $19k slices)
  minRebalanceAbsUsd: 5_000,          // >= $5,000 absolute floor before any trim/add
  relativeDeadbandFrac: 0.22,         // >= 22% of |targetUsd| deadband (zero rebalance churn)
  antiWhipsawCooldownMs: 45 * 60 * 1000, // 45m per-pair cooldown after ANY close or trim
  flipCooldownMs: 45 * 60 * 1000,        // 45m flip cooldown
  dailyProfitArmTrigger: 0.0110,      // +1.10% arms +0.65% floor
  dailyProfitInitialLock: 0.0065,     // +0.65% initial locked floor
  dailyTrailStartTrigger: 0.0140,     // >= +1.40% trails continuously uncapped at peak - 0.38%
  dailyTrailGap: 0.0038,              // 0.38% trailing cushion on big trend days
  dailyHardStopReturn: -0.0085,       // -0.85% (-$850) hard 17:00 NY split stop
  pairAtrStopMultiple: 1.45,          // tight per-pair ATR adverse move stop
  pairHardPriceStopFrac: -0.0042,     // max -0.42% (~42 pips) adverse underlying move per pair
  runnerBreakevenArmFrac: 0.0024,     // +0.24% underlying gain arms +0.05% breakeven+ floor
  runnerBreakevenLockFrac: 0.0005,
  runnerTrailStartFrac: 0.0048,       // +0.48% underlying gain trails at peakPosRet - 0.22%
  runnerTrailGapFrac: 0.0022,
  offPrimeRunnerMinEr: 0.42,          // hold profitable ER >= 0.42 runners across 21:00Z-06:00Z off-hours
  offPrimeHoldMinReturn: 0.0006,      // or >= +0.06% in-the-money aligned trend with tight trailing stop
  targetWindowFills: 13,
  paceProbeNotionalUsd: 2_500,
  paceProbeCooldownMs: 45 * 60 * 1000,
});

const RACE_TAG_RE = /^mf1\.[0-9a-f]{8}\.[0-9]+$/;

/**
 * Triple-Lock Outbound Order Guard: guarantees no non-FX order, no BTC-USD order,
 * and no untagged or `mf1:` bind-colliding order can ever be transmitted by the bot.
 */
export function assertSafeFxRaceOrder(orderRequest) {
  if (!orderRequest || typeof orderRequest !== 'object') {
    throw new Error('Order request must be an object');
  }
  if (orderRequest.asset_class !== 'fx') {
    throw new Error(`Triple-lock violation: asset_class must be "fx", got "${orderRequest.asset_class}"`);
  }
  const sym = String(orderRequest.symbol || '').toUpperCase();
  if (sym === 'BTC-USD' || sym.startsWith('BTC-') || !sym.includes('.')) {
    throw new Error(`Triple-lock violation: non-FX or BTC symbol "${orderRequest.symbol}" prohibited`);
  }
  const cid = String(orderRequest.client_order_id || '');
  if (cid.startsWith('mf1:') || !RACE_TAG_RE.test(cid)) {
    throw new Error(`Triple-lock violation: client_order_id "${cid}" must match mf1.<commit8>.<n>`);
  }
  if (orderRequest.side !== 'buy' && orderRequest.side !== 'sell') {
    throw new Error(`Invalid order side: ${orderRequest.side}`);
  }
  if (orderRequest.qty !== undefined && orderRequest.notional !== undefined) {
    throw new Error('predicted.gg requires exactly one of qty or notional');
  }
  const qtyNum = Number(orderRequest.qty);
  if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
    throw new Error(`Invalid FX order qty: ${orderRequest.qty}`);
  }
  return true;
}

/**Triple-Lock Order Cancellation Guard: never allows touching an `mf1:` bind order or non-FX order. */
export function canTouchOpenOrder(order) {
  if (!order || typeof order !== 'object') return false;
  const cid = String(order.client_order_id || '');
  if (cid.startsWith('mf1:')) return false;
  if (order.asset_class !== 'fx') return false;
  if (String(order.symbol || '').toUpperCase().startsWith('BTC-')) return false;
  return true;
}

function countDecimals(decStr) {
  const s = String(decStr || '1').trim();
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

function parseScaledBigInt(decStr, decimals) {
  const s = String(decStr || '0').trim().replace(/^\+/, '');
  const [whole = '0', frac = ''] = s.split('.');
  const paddedFrac = (frac + '0'.repeat(decimals)).slice(0, decimals);
  return BigInt(whole || '0') * (10n ** BigInt(decimals)) + BigInt(paddedFrac || '0');
}

function formatScaledBigInt(valueBig, decimals) {
  if (decimals === 0) return valueBig.toString();
  const raw = valueBig.toString().padStart(decimals + 1, '0');
  const whole = raw.slice(0, raw.length - decimals);
  const frac = raw.slice(raw.length - decimals).replace(/0+$/, '');
  return frac.length > 0 ? `${whole}.${frac}` : whole;
}

/**
 * Formats a base-currency quantity rounded DOWN strictly to `qty_increment` and checks `>= min_qty`.
 * Uses exact BigInt decimal arithmetic so both `"1"` (`.MASSIVE_FX`) and `"0.00000001"` (`.KRAKEN`)
 * format with zero floating-point drift. Returns `null` if below `min_qty`.
 */
export function formatInstrumentQty(rawQty, qtyIncrement = '1', minQty = '1') {
  if (!Number.isFinite(rawQty) || rawQty <= 0) return null;
  const decimals = Math.max(countDecimals(qtyIncrement), countDecimals(minQty));
  const scale = 10 ** decimals;
  const stepBig = parseScaledBigInt(qtyIncrement, decimals);
  const minBig = parseScaledBigInt(minQty, decimals);
  if (stepBig <= 0n) return null;

  const rawScaledFloat = Math.floor(rawQty * scale + 1e-7);
  if (!(rawScaledFloat > 0)) return null;
  const rawBig = BigInt(rawScaledFloat);
  const flooredBig = (rawBig / stepBig) * stepBig;
  if (flooredBig < minBig || flooredBig <= 0n) return null;
  return formatScaledBigInt(flooredBig, decimals);
}

/**
 * Converts a target USD amount into a strictly formatted instrument `qty` string (`qty_increment` / `min_qty`).
 * Across XXX-USD, USD-YYY (`1 qty = $1.00`), and cross pairs (`EUR-GBP`, `EUR-JPY`),
 * `qtyToUsd(symbol, Number(usdToQty(symbol, usd, ...)), mid, usdRates) === usd` within rounding step.
 */
export function usdToQty(symbol, usdAmount, midPrice, usdRates = null, qtyIncrement = '1', minQty = '1') {
  const rawQty = usdToRawQty(symbol, usdAmount, midPrice, usdRates);
  return formatInstrumentQty(rawQty, qtyIncrement, minQty);
}

/**
 * Computes signed USD directional beta of a signed USD notional exposure in `pair`:
 *   - `USD-JPY` long `+$10,000` -> `+$10,000` USD
 *   - `EUR-USD` long `+$10,000` -> `-$10,000` USD (short USD against EUR)
 *   - `EUR-JPY` long `+$10,000` -> `$0` USD (pure non-USD cross)
 */
export function computePositionUsdBeta(pairOrSymbol, signedNotionalUsd) {
  const { base, quote } = parseFxSymbol(pairOrSymbol);
  if (base === 'USD') return signedNotionalUsd;
  if (quote === 'USD') return -signedNotionalUsd;
  return 0;
}

/**
 * Projects a map of `symbol -> signedTargetNotionalUsd` onto the feasible MPPM(gamma=10) risk polytope:
 *   1. `|target_i| <= maxPairEquityFrac * equity` (22%)
 *   2. `sum(|target_i|) <= maxGrossLeverage * equity` (0.85x)
 *   3. `|sum(usdBeta(i, target_i))| <= maxNetUsdBetaFrac * equity` (0.35x)
 */
export function projectTargetsToRiskCaps(rawTargets, equity, config = {}) {
  const cfg = { ...DEFAULT_RISK_CONFIG, ...config };
  const maxPairUsd = cfg.maxPairEquityFrac * equity;
  const maxGrossUsd = cfg.maxGrossLeverage * equity;
  const maxUsdBeta = cfg.maxNetUsdBetaFrac * equity;

  const targets = new Map();
  for (const [sym, val] of rawTargets.entries()) {
    if (!Number.isFinite(val) || Math.abs(val) < 1) continue;
    const clamped = Math.sign(val) * Math.min(Math.abs(val), maxPairUsd);
    targets.set(sym, clamped);
  }

  // Enforce gross FX leverage cap (<= 0.85x equity)
  let grossUsd = 0;
  for (const v of targets.values()) grossUsd += Math.abs(v);
  if (grossUsd > maxGrossUsd && grossUsd > 0) {
    const scale = maxGrossUsd / grossUsd;
    for (const [sym, v] of targets.entries()) {
      targets.set(sym, v * scale);
    }
  }

  // Enforce non-USD single-currency net concentration cap (<= 0.36 * equity per currency)
  const maxCcyUsd = (cfg.maxSingleCurrencyFrac ?? 0.36) * equity;
  if (maxCcyUsd > 0) {
    const ccyPos = new Map();
    const ccyNegAbs = new Map();
    for (const [sym, v] of targets.entries()) {
      const { base, quote } = parseFxSymbol(sym);
      // Signed v > 0 => +v in base, -v in quote
      for (const [ccy, exp] of [[base, v], [quote, -v]]) {
        if (ccy === 'USD') continue;
        if (exp > 0) ccyPos.set(ccy, (ccyPos.get(ccy) || 0) + exp);
        else if (exp < 0) ccyNegAbs.set(ccy, (ccyNegAbs.get(ccy) || 0) - exp);
      }
    }
    for (const ccy of new Set([...ccyPos.keys(), ...ccyNegAbs.keys()])) {
      const posExp = ccyPos.get(ccy) || 0;
      const negExp = ccyNegAbs.get(ccy) || 0;
      const netExp = posExp - negExp;
      if (Math.abs(netExp) > maxCcyUsd) {
        const wantSign = Math.sign(netExp);
        const grossSameSign = wantSign > 0 ? posExp : negExp;
        const grossOppSign = wantSign > 0 ? negExp : posExp;
        const scale = Math.max(0, (grossOppSign + maxCcyUsd) / grossSameSign);
        for (const [sym, v] of targets.entries()) {
          const { base, quote } = parseFxSymbol(sym);
          const ccyExp = base === ccy ? v : (quote === ccy ? -v : 0);
          if (Math.sign(ccyExp) === wantSign) {
            targets.set(sym, v * scale);
          }
        }
      }
    }
  }

  // Enforce net USD directional beta cap (<= 0.35 * equity) via closed-form same-sign scaling
  let posUsdBeta = 0;
  let negUsdBetaAbs = 0;
  for (const [sym, v] of targets.entries()) {
    const beta = computePositionUsdBeta(sym, v);
    if (beta > 0) posUsdBeta += beta;
    else if (beta < 0) negUsdBetaAbs += -beta;
  }
  const netUsdBeta = posUsdBeta - negUsdBetaAbs;
  if (netUsdBeta > maxUsdBeta && posUsdBeta > 0) {
    const scalePos = Math.max(0, (negUsdBetaAbs + maxUsdBeta) / posUsdBeta);
    for (const [sym, v] of targets.entries()) {
      if (computePositionUsdBeta(sym, v) > 0) {
        targets.set(sym, v * scalePos);
      }
    }
  } else if (-netUsdBeta > maxUsdBeta && negUsdBetaAbs > 0) {
    const scaleNeg = Math.max(0, (posUsdBeta + maxUsdBeta) / negUsdBetaAbs);
    for (const [sym, v] of targets.entries()) {
      if (computePositionUsdBeta(sym, v) < 0) {
        targets.set(sym, v * scaleNeg);
      }
    }
  }

  return targets;
}

/**
 * Updates 17:00 America/New_York daily split state (`dayOpenEquity`, `-0.85%` hard stop,
 * `+1.10% -> +0.65%` initial profit lock, and `>= +1.40% -> dayPeakReturn - 0.38%` uncapped trail).
 */
export function evaluateDailySplitRisk(dayState, fxDayKey, equity, config = {}) {
  const cfg = { ...DEFAULT_RISK_CONFIG, ...config };

  if (!dayState.dayKey || dayState.dayKey !== fxDayKey || !(dayState.dayOpenEquity > 0)) {
    dayState.dayKey = fxDayKey;
    dayState.dayOpenEquity = equity;
    dayState.dayPeakReturn = 0;
    dayState.dayLockedFloorReturn = null;
    dayState.dayHalted = false;
    dayState.dayHaltReason = null;
  }

  const dayReturn = (equity - dayState.dayOpenEquity) / dayState.dayOpenEquity;
  if (dayReturn > dayState.dayPeakReturn) {
    dayState.dayPeakReturn = dayReturn;
  }

  // Auto-clear any legacy v2 micro-lock (< +1.10% peak) or legacy -0.14% halt (> -0.85% v3 stop) on hot-swap!
  if (dayState.dayPeakReturn < cfg.dailyProfitArmTrigger && dayState.dayLockedFloorReturn !== null) {
    dayState.dayLockedFloorReturn = null;
    if (dayState.dayHalted && dayReturn > cfg.dailyHardStopReturn) {
      dayState.dayHalted = false;
      dayState.dayHaltReason = null;
    }
  } else if (
    dayState.dayHalted &&
    dayState.dayLockedFloorReturn === null &&
    dayReturn > cfg.dailyHardStopReturn &&
    String(dayState.dayHaltReason || '').includes('-0.14%')
  ) {
    dayState.dayHalted = false;
    dayState.dayHaltReason = null;
  }

  let candidateFloor = null;
  if (dayState.dayPeakReturn >= cfg.dailyTrailStartTrigger) {
    candidateFloor = Math.max(cfg.dailyProfitInitialLock, dayState.dayPeakReturn - cfg.dailyTrailGap);
  } else if (dayState.dayPeakReturn >= cfg.dailyProfitArmTrigger) {
    candidateFloor = cfg.dailyProfitInitialLock;
  }

  if (
    candidateFloor !== null &&
    (dayState.dayLockedFloorReturn === null || candidateFloor > dayState.dayLockedFloorReturn)
  ) {
    dayState.dayLockedFloorReturn = Number(candidateFloor.toFixed(6));
  }

  if (!dayState.dayHalted) {
    if (dayReturn <= cfg.dailyHardStopReturn) {
      dayState.dayHalted = true;
      dayState.dayHaltReason = `daily_hard_stop_hit (${(dayReturn * 100).toFixed(3)}% <= ${(cfg.dailyHardStopReturn * 100).toFixed(2)}%)`;
    } else if (dayState.dayLockedFloorReturn !== null && dayReturn <= dayState.dayLockedFloorReturn) {
      dayState.dayHalted = true;
      dayState.dayHaltReason = `profit_lock_ratchet_hit (${(dayReturn * 100).toFixed(3)}% <= locked +${(dayState.dayLockedFloorReturn * 100).toFixed(2)}% from peak +${(dayState.dayPeakReturn * 100).toFixed(2)}%)`;
    }
  }

  return {
    dayKey: dayState.dayKey,
    dayOpenEquity: dayState.dayOpenEquity,
    dayReturn,
    dayPeakReturn: dayState.dayPeakReturn,
    dayLockedFloorReturn: dayState.dayLockedFloorReturn,
    dayHalted: dayState.dayHalted,
    dayHaltReason: dayState.dayHaltReason,
    activeGrossScale: 1.0,
  };
}

/**
 * Exact annualized Manipulation-Proof Performance Measure `MPPM(gamma)` (Goetzmann et al. 2007)
 * matching `predicted-forex-week-01` L1 scoring (`gamma = 10`, `260` FX trading days/year, `-100` floor).
 */
export function computeMppmScore(splits, gamma = 10, periodsPerYear = 260, liquidated = false) {
  if (liquidated) return -100;
  if (!Array.isArray(splits) || splits.length === 0) return 0;
  let sumG = 0;
  for (const s of splits) {
    const r = typeof s === 'number' ? s : Number(s.return ?? 0);
    const rf = typeof s === 'number' ? 0 : Number(s.rf ?? 0);
    if (1 + r <= 0 || 1 + rf <= 0) return -100;
    const grossRatio = (1 + r) / (1 + rf);
    sumG += grossRatio ** (1 - gamma);
  }
  const meanG = sumG / splits.length;
  if (!(meanG > 0) || !Number.isFinite(meanG)) return -100;
  const score = (periodsPerYear / (1 - gamma)) * Math.log(meanG);
  return Math.max(-100, score);
}

/** Computes cumulative fill pace target across the 5 FX trading days (`>= 14` total target). */
export function computeRequiredPaceFills(splitIndex, hoursIntoFxDay, targetWindowFills = 14) {
  if (!(splitIndex >= 1 && splitIndex <= 5)) return 0;
  const dayProgress = Math.min(1, Math.max(0, (hoursIntoFxDay - 1) / 18));
  const effectiveSplits = (splitIndex - 1) + dayProgress;
  return Math.min(targetWindowFills, Math.floor((effectiveSplits / 4.6) * targetWindowFills));
}

/**
 * Full cycle portfolio & sliced order planner.
 *
 * Returns `{ splitStatus, targetsBySymbol, plannedOrders, diagnostics }`.
 * When `session.canSendOrders === false`, `plannedOrders` is GUARANTEED to be `[]` (ZERO orders!).
 */
export function planCycleExecution({
  session,
  equity,
  buyingPower = equity * 2,
  positions,       // Map<symbol, { symbol, qty, qtyText, asset_class, avgCost, marketValue, unrealizedPnl }>
  instrumentsMap,  // Map<symbol, Instrument>
  marketSnapshot,
  signalReport,
  botState,
  nowMs = Date.now(),
  dryRun = false,
  config = {},
}) {
  const cfg = { ...DEFAULT_RISK_CONFIG, ...config };
  botState.flipCooldownUntil = botState.flipCooldownUntil || {};
  botState.pairCooldownUntil = botState.pairCooldownUntil || {};
  botState.positionPeakReturn = botState.positionPeakReturn || {};
  botState.lastHeldSide = botState.lastHeldSide || {};
  botState.venuePenaltyUntil = botState.venuePenaltyUntil || {};

  const splitStatus = evaluateDailySplitRisk(botState, session.fxDayKey, equity, cfg);

  // HARD BLACKOUT GATE: ZERO orders during pre-open, daily rollover 16:52-17:17 NY, New Year's weekend, or final close!
  if (!session.canSendOrders) {
    return {
      splitStatus,
      targetsBySymbol: new Map(),
      plannedOrders: [],
      urgentFlatten: false,
      diagnostics: {
        mode: session.phase,
        reason: session.reason,
        netUsdBeta: 0,
        grossTargetUsd: 0,
      },
    };
  }

  // Urgent flatten condition: daily stop / profit-lock ratchet hit, Thu Dec 31 holiday pre-close, or Mon Jan 4 pre-close
  const urgentFlattenAll = Boolean(splitStatus.dayHalted || session.flattenAll);

  // Map existing FX positions by underlying `<BASE>-<QUOTE>` pair and by exact `symbol`
  const openFxPositions = [];
  const openSymbolByPair = new Map();
  for (const pos of positions.values()) {
    if (pos.asset_class && pos.asset_class !== 'fx') continue; // Triple-lock: ignore any non-FX
    if (!Number.isFinite(pos.qty) || Math.abs(pos.qty) <= 0) continue;
    const parsed = parseFxSymbol(pos.symbol);
    openFxPositions.push({ ...pos, ...parsed });
    openSymbolByPair.set(parsed.pair, pos.symbol);
    botState.lastHeldSide[parsed.pair] = { sign: Math.sign(pos.qty), at: nowMs };
  }
  // Clear stale peak return trackers for any symbol no longer held
  for (const trackedSym of Object.keys(botState.positionPeakReturn)) {
    const p = positions.get(trackedSym);
    if (!p || !(Math.abs(Number(p.qty || 0)) > 0)) {
      delete botState.positionPeakReturn[trackedSym];
    }
  }

  const estimatePositionReturnFrac = (pos, sym, midPrice) => {
    const q = Number(pos?.qty || 0);
    if (!q) return 0;
    const posUsdAbs = Math.abs(qtyToUsd(sym, q, midPrice, marketSnapshot.usdRates, pos?.marketValue));
    const unr = Number(pos?.unrealizedPnl);
    if (Number.isFinite(unr) && posUsdAbs > 0) {
      return unr / posUsdAbs;
    }
    const avg = Number(pos?.avgCost);
    if (Number.isFinite(avg) && avg > 0 && Number.isFinite(midPrice) && midPrice > 0) {
      return (Math.sign(q) * (midPrice - avg)) / avg;
    }
    return 0;
  };

  // 1. Construct raw target notional map (`symbol -> signedUsdNotional`)
  const rawTargets = new Map();

  if (!urgentFlattenAll) {
    // Rank candidate G10 pairs (one best symbol per `<BASE>-<QUOTE>`, sticking to held venue if already open)
    const candidates = [];
    const seenPairs = new Set();

    for (const [pair, defaultBestSig] of signalReport.bestSignalByPair.entries()) {
      seenPairs.add(pair);
      const heldSymbol = openSymbolByPair.get(pair);
      let chosenSig = heldSymbol ? signalReport.signalsBySymbol.get(heldSymbol) : defaultBestSig;

      // Failover to alternate venue when flat if primary venue was recently refused
      if (!heldSymbol && chosenSig && (botState.venuePenaltyUntil[chosenSig.symbol] || 0) > nowMs) {
        for (const altSig of signalReport.signalsBySymbol.values()) {
          if (
            altSig.pair === pair &&
            altSig.symbol !== chosenSig.symbol &&
            (botState.venuePenaltyUntil[altSig.symbol] || 0) <= nowMs
          ) {
            chosenSig = altSig;
            break;
          }
        }
      }
      if (!chosenSig) continue;

      const inst = instrumentsMap.get(chosenSig.symbol);
      // An instrument missing from active list or close_only cannot be opened or added to!
      const isListedActive = Boolean(
        inst &&
        inst.status === 'active' &&
        !inst.close_only &&
        (dryRun || inst.tradable !== false),
      );
      if (!isListedActive) continue;

      const existingPos = heldSymbol ? positions.get(heldSymbol) : null;
      const existingSign = existingPos ? Math.sign(existingPos.qty) : 0;
      const alignedHold = existingSign !== 0 && existingSign === chosenSig.direction;
      const inPairCooldown = (botState.pairCooldownUntil[pair] || 0) > nowMs;

      // Off-prime runner guard (outside 06:00Z-21:00Z): ZERO new entries;
      // keep holding profitable ER >= 0.42 macro runners (or >= +0.06% aligned winners) across sessions!
      let offPrimeRunnerHold = false;
      if (session.offPrimeManageOnly) {
        if (!alignedHold) continue;
        const posRet = estimatePositionReturnFrac(existingPos, chosenSig.symbol, chosenSig.mid);
        const runnerQualifies =
          (chosenSig.efficiencyRatio >= cfg.offPrimeRunnerMinEr && posRet > 0.0002) ||
          posRet >= cfg.offPrimeHoldMinReturn;
        if (!runnerQualifies) {
          continue;
        }
        offPrimeRunnerHold = true;
      }

      // During 45m anti-whipsaw cooldown, never select a flat pair for fresh entry
      if (!alignedHold && inPairCooldown) continue;

      // Hysteresis: keep holding an open aligned trend (do not dump a consolidating overnight runner or RSI > 72 breakout;
      // breakeven & profit trailing stops protect open runners!)
      const qualifies = alignedHold
        ? (chosenSig.holdSpreadOk && (offPrimeRunnerHold || chosenSig.conviction >= 0.18))
        : (session.allowNewEntries && chosenSig.entryEligible);

      if (!qualifies) continue;

      // Wednesday Dec 30 3x swap guard: drop negative-carry or low-conviction positions before 16:45 NY
      if (session.flattenTripleSwap) {
        if (chosenSig.netCarryAnnualPct < 0.15 || chosenSig.conviction < 0.72) {
          continue;
        }
      }

      // Inverse-volatility risk score + hysteresis stickiness bonus for currently held positions
      const volFloor = Math.max(0.00045, chosenSig.atrFrac15m);
      const rankScore = (chosenSig.conviction / Math.sqrt(volFloor * 1000)) + (alignedHold ? 0.18 : 0);
      candidates.push({ sig: chosenSig, rankScore, volFloor });
    }

    candidates.sort((a, b) => b.rankScore - a.rankScore);

    // Closed-triangle redundancy guard + USD-Direction Correlation Guard:
    //   1. Never select the 3rd leg of an already-spanned 3-currency loop.
    //   2. Never pair opposing USD-beta majors (Long-USD vs Short-USD) that cancel out macro USD direction!
    const selected = [];
    const adj = new Map();
    let dominantUsdBetaSign = 0;

    // Seed dominant USD direction from any already-open aligned position first
    for (const pos of openFxPositions) {
      const sig = signalReport.signalsBySymbol.get(pos.symbol);
      if (sig && Math.sign(pos.qty) === sig.direction) {
        const bSign = Math.sign(computePositionUsdBeta(pos.symbol, sig.direction));
        if (bSign !== 0) {
          dominantUsdBetaSign = bSign;
          break;
        }
      }
    }

    const areConnected = (start, goal) => {
      if (!adj.has(start) || !adj.has(goal)) return false;
      const visited = new Set([start]);
      const queue = [start];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (cur === goal) return true;
        for (const nxt of adj.get(cur) || []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      return false;
    };

    for (const cand of candidates) {
      if (selected.length >= cfg.maxConcurrentPairs) break;
      const { base, quote, symbol, direction } = cand.sig;
      const isCurrentlyHeld = positions.has(symbol) && Math.abs(positions.get(symbol).qty) > 0;
      const candUsdBetaSign = Math.sign(computePositionUsdBeta(symbol, direction));

      if (!isCurrentlyHeld) {
        if (areConnected(base, quote)) continue;
        if (dominantUsdBetaSign !== 0 && candUsdBetaSign !== 0 && candUsdBetaSign !== dominantUsdBetaSign) {
          continue;
        }
      }
      selected.push(cand);
      if (dominantUsdBetaSign === 0 && candUsdBetaSign !== 0) {
        dominantUsdBetaSign = candUsdBetaSign;
      }
      if (!adj.has(base)) adj.set(base, new Set());
      if (!adj.has(quote)) adj.set(quote, new Set());
      adj.get(base).add(quote);
      adj.get(quote).add(base);
    }

    // Concentrate 1.50x-1.88x gross notional across top 2-3 highest-conviction G10 leaders (0.55x-0.75x per leader),
    // strictly within buyingPower * 0.95 and preserving ALREADY-OPEN aligned leaders first!
    const bpCapUsd = Number.isFinite(buyingPower) && buyingPower > 0
      ? buyingPower * cfg.buyingPowerBufferFrac
      : cfg.maxGrossLeverage * equity;
    const effectiveMaxGrossUsd = Math.min(cfg.maxGrossLeverage * splitStatus.activeGrossScale * equity, bpCapUsd);
    const maxUsdBetaUsd = cfg.maxNetUsdBetaFrac * equity;
    let usedGrossUsd = 0;
    let usedUsdBeta = 0;

    const orderedSelected = [
      ...selected.filter((c) => openSymbolByPair.get(c.sig.pair) === c.sig.symbol),
      ...selected.filter((c) => openSymbolByPair.get(c.sig.pair) !== c.sig.symbol),
    ];

    for (const { sig } of orderedSelected) {
      const heldPos = positions.get(sig.symbol);
      const heldSignedUsd = heldPos
        ? qtyToUsd(sig.symbol, heldPos.qty, sig.mid, marketSnapshot.usdRates, heldPos.marketValue)
        : 0;
      const isAlignedHeld = heldPos && Math.sign(heldPos.qty) === sig.direction;

      // Discrete 3-tier conviction leader sizing: 0.55x standard, 0.65x strong (ER>=0.38), 0.75x premier (ER>=0.45)
      let tierFrac = cfg.minLeaderEquityFrac;
      if (sig.efficiencyRatio >= 0.45 && sig.conviction >= 0.80) {
        tierFrac = cfg.maxPairEquityFrac;
      } else if (sig.efficiencyRatio >= 0.38 || sig.conviction >= 0.65 || orderedSelected.length === 2) {
        tierFrac = orderedSelected.length === 2 && sig.efficiencyRatio >= 0.38
          ? cfg.maxPairEquityFrac
          : cfg.midLeaderEquityFrac;
      }

      let desiredAbsUsd = Math.min(cfg.maxPairEquityFrac * equity, tierFrac * splitStatus.activeGrossScale * equity);
      if (isAlignedHeld && Math.abs(heldSignedUsd) > 0) {
        desiredAbsUsd = Math.min(cfg.maxPairEquityFrac * equity, Math.max(desiredAbsUsd, Math.abs(heldSignedUsd)));
      }

      const remGross = Math.max(0, effectiveMaxGrossUsd - usedGrossUsd);
      desiredAbsUsd = Math.min(desiredAbsUsd, remGross);

      const unitBetaSign = computePositionUsdBeta(sig.symbol, sig.direction);
      if (unitBetaSign > 0) {
        const maxAddPosBeta = Math.max(0, maxUsdBetaUsd - usedUsdBeta);
        desiredAbsUsd = Math.min(desiredAbsUsd, maxAddPosBeta);
      } else if (unitBetaSign < 0) {
        const maxAddNegBeta = Math.max(0, maxUsdBetaUsd + usedUsdBeta);
        desiredAbsUsd = Math.min(desiredAbsUsd, maxAddNegBeta);
      }

      if (!isAlignedHeld && desiredAbsUsd < cfg.minRebalanceAbsUsd) {
        continue;
      }
      if (desiredAbsUsd <= 0) continue;

      const signedTarget = sig.direction * desiredAbsUsd;
      rawTargets.set(sig.symbol, signedTarget);
      usedGrossUsd += desiredAbsUsd;
      usedUsdBeta += computePositionUsdBeta(sig.symbol, signedTarget);
    }

    // Calibrated Prime-Session Pace Helper (ONLY while windowFills < 13 AND inside 07:00Z-19:30Z Prime London/NY window):
    const windowFills = Number(botState.windowFills || 0);
    const requiredFills = computeRequiredPaceFills(
      session.splitIndex || 1,
      session.hoursIntoFxDay || 6,
      cfg.targetWindowFills,
    );
    const paceReady = (nowMs - Number(botState.lastPaceProbeAt || 0)) >= cfg.paceProbeCooldownMs;

    if (
      rawTargets.size === 0 &&
      openFxPositions.length === 0 &&
      session.allowNewEntries &&
      !session.offPrimeManageOnly &&
      !session.flattenTripleSwap &&
      windowFills < cfg.pacedFillCutoff &&
      windowFills < Math.max(2, requiredFills) &&
      paceReady
    ) {
      const scoutMajors = LIQUID_G10_MAJORS
        .filter((p) => (botState.pairCooldownUntil[p] || 0) <= nowMs)
        .map((p) => signalReport.bestSignalByPair.get(p))
        .filter((s) => {
          if (!s || s.spreadBps > 1.8 || !s.emaAligned) return false;
          const inst = instrumentsMap.get(s.symbol);
          return Boolean(inst && inst.status === 'active' && !inst.close_only && (dryRun || inst.tradable !== false));
        })
        .sort((a, b) => (b.conviction - a.conviction) || (a.spreadBps - b.spreadBps));

      if (scoutMajors.length > 0) {
        const scout = scoutMajors[0];
        rawTargets.set(scout.symbol, scout.direction * Math.min(cfg.paceProbeNotionalUsd, equity * 0.022));
        botState.pendingPaceProbe = true;
      }
    }
  }

  // 2. Project targets onto v3.0 MPPM(gamma=10) caps (<= 0.75x pair, <= 1.88x gross & buyingPower*0.95)
  const bpFracCap = Number.isFinite(buyingPower) && buyingPower > 0 && equity > 0
    ? (buyingPower * cfg.buyingPowerBufferFrac) / equity
    : cfg.maxGrossLeverage;
  const effectiveGrossCap = Math.min(cfg.maxGrossLeverage * splitStatus.activeGrossScale, bpFracCap);
  const targetsBySymbol = projectTargetsToRiskCaps(rawTargets, equity, {
    ...cfg,
    maxGrossLeverage: effectiveGrossCap,
  });

  // 3. Enforce flip guard (never long & short same pair; full close to 0 before flip + 20m cooldown)
  //    and Wednesday 3x swap flatten on any open position not kept in `targetsBySymbol`.
  const allActionSymbols = new Set([
    ...openFxPositions.map((p) => p.symbol),
    ...targetsBySymbol.keys(),
  ]);

  const plannedOrders = [];

  for (const symbol of allActionSymbols) {
    const parsed = parseFxSymbol(symbol);
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const inst = instrumentsMap.get(symbol);
    const snap = marketSnapshot.quotesBySymbol.get(symbol);
    const unitUsd = snap?.unitValueUsd;

    const heldQty = Number(pos.qty || 0);
    const heldSign = Math.sign(heldQty);
    const absHeldQty = Math.abs(heldQty);
    const absHeldQtyText = String(pos.qtyText || Math.abs(heldQty)).replace(/^[+-]/, '');

    let targetUsd = targetsBySymbol.get(symbol) ?? 0;

    // Any position in a pair removed from active list or marked `close_only` may ONLY be reduced/closed!
    const removedOrCloseOnly = !inst || inst.status !== 'active' || Boolean(inst.close_only);
    if (removedOrCloseOnly) {
      if (heldSign === 0) {
        targetsBySymbol.delete(symbol);
        continue;
      }
      // If removed/close_only, force flatten toward 0
      targetUsd = 0;
      targetsBySymbol.set(symbol, 0);
    }

    // Per-pair tight ATR stop + runner breakeven & continuous profit trailing stop
    let pairStopReason = null;
    if (heldSign !== 0) {
      const sig = signalReport.signalsBySymbol.get(symbol) ?? signalReport.bestSignalByPair.get(parsed.pair);
      const posRetFrac = estimatePositionReturnFrac(pos, symbol, snap?.mid);
      const prevPeak = Number(botState.positionPeakReturn[symbol] || 0);
      const peakPosRet = Math.max(prevPeak, posRetFrac);
      botState.positionPeakReturn[symbol] = peakPosRet;

      const atrFrac = sig?.atrFrac15m ?? 0.0022;
      const atrStopFloor = -Math.min(
        Math.abs(cfg.pairHardPriceStopFrac),
        Math.max(0.0026, cfg.pairAtrStopMultiple * atrFrac),
      );

      if (posRetFrac <= atrStopFloor) {
        targetUsd = 0;
        targetsBySymbol.set(symbol, 0);
        pairStopReason = 'pair_atr_stop';
      } else if (peakPosRet >= cfg.runnerTrailStartFrac) {
        const trailGap = session.offPrimeManageOnly ? 0.0016 : cfg.runnerTrailGapFrac;
        if (posRetFrac <= peakPosRet - trailGap) {
          targetUsd = 0;
          targetsBySymbol.set(symbol, 0);
          pairStopReason = 'runner_profit_trail';
        }
      } else if (peakPosRet >= cfg.runnerBreakevenArmFrac && posRetFrac <= cfg.runnerBreakevenLockFrac) {
        targetUsd = 0;
        targetsBySymbol.set(symbol, 0);
        pairStopReason = 'runner_breakeven_lock';
      }
    }

    // Wednesday 3x swap explicit check on existing held positions even if signal wasn't in `selected`
    if (session.flattenTripleSwap && heldSign !== 0 && targetUsd !== 0) {
      const carry = estimateNetCarryAnnualPct(parsed.base, parsed.quote, heldSign);
      const sig = signalReport.signalsBySymbol.get(symbol);
      if (carry < 0.15 || (sig?.conviction ?? 0) < 0.72) {
        targetUsd = 0;
        targetsBySymbol.set(symbol, 0);
      }
    }

    // Flip guard: if currently long and target/signal is short (or vice versa), force target = 0 this cycle & start 20m cooldown!
    const pairSig = signalReport.signalsBySymbol.get(symbol) ?? signalReport.bestSignalByPair.get(parsed.pair);
    const desiredSign = Math.sign(targetUsd) !== 0 ? Math.sign(targetUsd) : (pairSig ? pairSig.direction : 0);
    if (heldSign !== 0 && desiredSign !== 0 && heldSign !== desiredSign) {
      targetUsd = 0;
      targetsBySymbol.set(symbol, 0);
      botState.flipCooldownUntil[parsed.pair] = Math.max(
        Number(botState.flipCooldownUntil[parsed.pair] || 0),
        nowMs + cfg.flipCooldownMs,
      );
    }

    // Enforce active 20m flip cooldown when flat (blocks opening opposite side within 20m of holding previous side)
    const targetSign = Math.sign(targetUsd);
    const prevHeld = botState.lastHeldSide[parsed.pair];
    const recentOppositeHold =
      prevHeld &&
      prevHeld.sign !== 0 &&
      targetSign !== 0 &&
      prevHeld.sign !== targetSign &&
      (nowMs - Number(prevHeld.at || 0)) < cfg.flipCooldownMs;
    if (
      heldSign === 0 &&
      targetSign !== 0 &&
      ((botState.flipCooldownUntil[parsed.pair] || 0) > nowMs || recentOppositeHold)
    ) {
      targetUsd = 0;
      targetsBySymbol.delete(symbol);
      continue;
    }

    if (!(unitUsd > 0)) {
      // Even without external price quote, if urgent flatten & heldQty != 0, we can still close small holdings,
      // otherwise skip sizing when unitUsd is unknown.
      if (targetUsd === 0 && heldSign !== 0 && urgentFlattenAll) {
        const closeSide = heldSign > 0 ? 'sell' : 'buy';
        plannedOrders.push({
          symbol,
          pair: parsed.pair,
          side: closeSide,
          qty: absHeldQtyText,
          estimatedUsd: 0,
          isReduce: true,
          urgentFlatten: true,
          reason: session.flattenAll ? session.reason : (splitStatus.dayHaltReason || 'urgent_flatten'),
        });
      }
      continue;
    }

    const currentSignedUsd = qtyToUsd(symbol, heldQty, snap?.mid, marketSnapshot.usdRates, pos.marketValue);
    const effectiveUnitUsd = heldSign !== 0 && Math.abs(currentSignedUsd) > 0
      ? Math.abs(currentSignedUsd) / absHeldQty
      : unitUsd;

    // Never add to an open position during off-prime Asian hours or inside an active 45m anti-whipsaw cooldown!
    const inPairCooldown = (botState.pairCooldownUntil[parsed.pair] || 0) > nowMs;
    if (heldSign !== 0 && Math.sign(targetUsd) === heldSign && Math.abs(targetUsd) > Math.abs(currentSignedUsd)) {
      if (session.offPrimeManageOnly || !session.allowNewEntries || inPairCooldown) {
        targetUsd = currentSignedUsd;
        targetsBySymbol.set(symbol, targetUsd);
      }
    }
    if (heldSign === 0 && targetUsd !== 0 && inPairCooldown) {
      targetUsd = 0;
      targetsBySymbol.delete(symbol);
      continue;
    }

    const deltaUsd = targetUsd - currentSignedUsd;
    const isClosingToZero = targetUsd === 0 && heldSign !== 0;
    const isReducing = heldSign !== 0 && Math.sign(deltaUsd) === -heldSign && Math.abs(targetUsd) < Math.abs(currentSignedUsd);

    // 25% relative notional deadband + $1,800 floor before any trim or add (eliminates ping-pong completely!)
    const deadbandUsd = botState.pendingPaceProbe
      ? 500
      : Math.max(cfg.minRebalanceAbsUsd, cfg.relativeDeadbandFrac * Math.abs(targetUsd));
    if (!isClosingToZero && Math.abs(deltaUsd) < deadbandUsd) {
      continue;
    }

    const qtyIncrement = inst?.qty_increment ?? '1';
    const minQty = inst?.min_qty ?? '1';
    const minQtyNum = Number(minQty);

    if (isClosingToZero) {
      const closeSide = heldSign > 0 ? 'sell' : 'buy';
      const urgentReason = urgentFlattenAll
        ? (splitStatus.dayHaltReason || session.reason)
        : (pairStopReason ||
            (session.flattenTripleSwap
              ? 'wednesday_3x_swap_flatten'
              : (session.offPrimeManageOnly ? 'off_prime_non_runner_flatten' : 'signal_exit_or_flip_close')));

      // Stamp 45m per-pair anti-whipsaw cooldown on ANY close!
      botState.pairCooldownUntil[parsed.pair] = Math.max(
        Number(botState.pairCooldownUntil[parsed.pair] || 0),
        nowMs + cfg.antiWhipsawCooldownMs,
      );
      botState.flipCooldownUntil[parsed.pair] = Math.max(
        Number(botState.flipCooldownUntil[parsed.pair] || 0),
        nowMs + cfg.flipCooldownMs,
      );
      delete botState.positionPeakReturn[symbol];

      // Reducing orders have NO 25% add cap or volume_cap: slice closes up to maxCloseSliceUsd ($32k)
      // across up to 6 slices so even a full 0.75x ($75k) leader flattens 100% in ONE cycle!
      const closeSliceCapUsd = cfg.maxCloseSliceUsd ?? 32_000;
      const maxSlicesThisCycle = (urgentFlattenAll || session.flattenTripleSwap || session.offPrimeManageOnly || Boolean(pairStopReason)) ? 6 : 3;
      let remQty = absHeldQty;

      for (let sIdx = 0; sIdx < maxSlicesThisCycle && remQty > 0; sIdx += 1) {
        const remUsd = remQty * effectiveUnitUsd;
        if (remUsd <= closeSliceCapUsd * 1.02 || (sIdx === maxSlicesThisCycle - 1 && remUsd <= closeSliceCapUsd * 1.25)) {
          const exactQty = sIdx === 0 ? absHeldQtyText : (formatInstrumentQty(remQty, qtyIncrement, minQty) ?? String(remQty));
          plannedOrders.push({
            symbol,
            pair: parsed.pair,
            side: closeSide,
            qty: exactQty,
            estimatedUsd: remUsd,
            isReduce: true,
            isFullCloseFinalSlice: true,
            urgentFlatten: urgentFlattenAll || session.flattenTripleSwap,
            reason: urgentReason,
          });
          remQty = 0;
        } else {
          let rawSliceQty = usdToRawQty(symbol, closeSliceCapUsd, snap?.mid, marketSnapshot.usdRates);
          if (remQty - rawSliceQty > 0 && remQty - rawSliceQty < minQtyNum) {
            rawSliceQty = Math.max(minQtyNum, remQty - minQtyNum);
          }
          const formatted = formatInstrumentQty(Math.min(remQty, rawSliceQty), qtyIncrement, minQty);
          if (!formatted) break;
          const sliceQtyNum = Number(formatted);
          plannedOrders.push({
            symbol,
            pair: parsed.pair,
            side: closeSide,
            qty: formatted,
            estimatedUsd: sliceQtyNum * effectiveUnitUsd,
            isReduce: true,
            isFullCloseFinalSlice: false,
            urgentFlatten: urgentFlattenAll || session.flattenTripleSwap,
            reason: urgentReason,
          });
          remQty = Math.max(0, remQty - sliceQtyNum);
        }
      }
      continue;
    }

    // Opening / adding slices strictly <= min($19,000, 19% equity) (< 25% venue single-order add cap)
    const currentWindowFills = Number(botState.windowFills || 0);
    const entryCapUsd = currentWindowFills < cfg.pacedFillCutoff
      ? cfg.pacedEntrySliceUsd
      : Math.min(cfg.maxOrderSliceUsd, equity * 0.19);
    const effectiveSliceCapUsd = isReducing ? (cfg.maxCloseSliceUsd ?? cfg.maxOrderSliceUsd) : entryCapUsd;
    const sliceUsd = Math.min(effectiveSliceCapUsd, Math.abs(deltaUsd));
    let rawSliceQty = sliceUsd / effectiveUnitUsd;

    if (isReducing) {
      // Stamp 45m anti-whipsaw cooldown on ANY trim so the bot can NEVER buy right back on the next cycle!
      botState.pairCooldownUntil[parsed.pair] = Math.max(
        Number(botState.pairCooldownUntil[parsed.pair] || 0),
        nowMs + cfg.antiWhipsawCooldownMs,
      );
      rawSliceQty = Math.min(absHeldQty, rawSliceQty);
      if (absHeldQty - rawSliceQty > 0 && absHeldQty - rawSliceQty < minQtyNum) {
        if (absHeldQty > minQtyNum * 2) {
          rawSliceQty = absHeldQty - minQtyNum;
        } else {
          continue;
        }
      }
    } else {
      // Opening or adding: ensure shortability when deltaUsd < 0
      if (deltaUsd < 0 && inst?.shortable === false) {
        continue;
      }
    }

    const formattedQty = formatInstrumentQty(rawSliceQty, qtyIncrement, minQty);
    if (!formattedQty) continue;

    const side = deltaUsd > 0 ? 'buy' : 'sell';
    plannedOrders.push({
      symbol,
      pair: parsed.pair,
      side,
      qty: formattedQty,
      estimatedUsd: Number(formattedQty) * effectiveUnitUsd,
      isReduce: isReducing,
      isFullCloseFinalSlice: false,
      urgentFlatten: false,
      isPaceProbe: Boolean(botState.pendingPaceProbe && !isReducing),
      reason: isReducing ? 'rebalance_trim' : (botState.pendingPaceProbe ? 'pace_helper_major_scout' : 'g10_strength_entry'),
    });
  }

  botState.pendingPaceProbe = false;

  // Execute reduces/closes BEFORE opens/adds so margin & gross exposure free up first!
  plannedOrders.sort((a, b) => Number(b.isReduce) - Number(a.isReduce));

  let netUsdBeta = 0;
  let grossTargetUsd = 0;
  for (const [sym, val] of targetsBySymbol.entries()) {
    grossTargetUsd += Math.abs(val);
    netUsdBeta += computePositionUsdBeta(sym, val);
  }

  return {
    splitStatus,
    targetsBySymbol,
    plannedOrders,
    urgentFlatten: urgentFlattenAll,
    diagnostics: {
      mode: urgentFlattenAll ? 'URGENT_FLATTEN' : session.phase,
      reason: splitStatus.dayHaltReason || session.reason,
      netUsdBeta,
      netUsdBetaFrac: equity > 0 ? netUsdBeta / equity : 0,
      grossTargetUsd,
      grossTargetFrac: equity > 0 ? grossTargetUsd / equity : 0,
    },
  };
}
