/**
 * Meridian G10 Macro — Autonomous Live Forex Execution Engine (`predicted-forex-week-01`).
 *
 * Capabilities:
 *   - Dynamic `GET /v1/instruments?asset_class=fx` discovery each cycle (`.KRAKEN` & `.MASSIVE_FX`)
 *   - Strict `17:00 America/New_York` split clock, blackout guards, Wed 3x swap & Thu holiday auto-flatten
 *   - Zero-cold-start 48+ bar `15m`/`1h` G10 currency-strength factor engine
 *   - USD-beta-balanced `MPPM(gamma=10)` sizing (`<= 0.85x` gross, `<= 22%` pair, `<= 0.35x` net USD beta)
 *   - `<= $8,000` order slicing formatted strictly to `qty_increment` / `min_qty`
 *   - `100%` `mf1.<commit8>.<n>` order tagging & triple-lock `mf1:` BTC-USD bind order protection
 *   - Supports `--dry-run` (sends ZERO live orders!), `--once` / `ONCE=1`, and atomic `BOT_STATE_FILE` persistence
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describeSessionTransition, evaluateFxSession } from './calendar.mjs';
import { DEFAULT_G10_PAIRS, FxFeedManager } from './feeds.mjs';
import { assertSafeFxRaceOrder, formatInstrumentQty, planCycleExecution } from './risk.mjs';
import { evaluateG10Signals } from './signals.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const RACE_OPENS_AT = '2026-12-27T18:38:00Z';

export function parseCliFlags(argv = process.argv.slice(2)) {
  const flags = {
    dryRun: process.env.DRY_RUN === '1',
    once: process.env.ONCE === '1',
  };
  for (const arg of argv) {
    if (arg === '--dry-run' || arg === '-n') flags.dryRun = true;
    if (arg === '--once' || arg === '-1') flags.once = true;
  }
  return flags;
}

export function loadBotState(stateFile) {
  const fallback = {
    version: 1,
    seq: Math.floor(Date.now() / 1000),
    dayKey: null,
    dayOpenEquity: null,
    dayPeakReturn: 0,
    dayLockedFloorReturn: null,
    dayHalted: false,
    dayHaltReason: null,
    windowFills: 0,
    ordersSubmitted: 0,
    lastPaceProbeAt: 0,
    flipCooldownUntil: {},
    pairCooldownUntil: {},
    positionPeakReturn: {},
    lastHeldSide: {},
    venuePenaltyUntil: {},
  };
  if (!stateFile || !existsSync(stateFile)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      ...fallback,
      ...parsed,
      seq: Math.max(fallback.seq, Number(parsed.seq || 0)),
      flipCooldownUntil: parsed.flipCooldownUntil || {},
      pairCooldownUntil: parsed.pairCooldownUntil || {},
      positionPeakReturn: parsed.positionPeakReturn || {},
      lastHeldSide: parsed.lastHeldSide || {},
      venuePenaltyUntil: parsed.venuePenaltyUntil || {},
    };
  } catch {
    return fallback;
  }
}

export function saveBotState(stateFile, botState) {
  if (!stateFile) return;
  const dir = dirname(stateFile);
  mkdirSync(dir, { recursive: true });
  const tmpFile = `${stateFile}.tmp`;
  const serializable = {
    version: 1,
    updatedAt: new Date().toISOString(),
    seq: botState.seq,
    dayKey: botState.dayKey,
    dayOpenEquity: botState.dayOpenEquity,
    dayPeakReturn: botState.dayPeakReturn,
    dayLockedFloorReturn: botState.dayLockedFloorReturn,
    dayHalted: botState.dayHalted,
    dayHaltReason: botState.dayHaltReason,
    windowFills: botState.windowFills,
    ordersSubmitted: botState.ordersSubmitted,
    lastPaceProbeAt: botState.lastPaceProbeAt,
    flipCooldownUntil: botState.flipCooldownUntil || {},
    pairCooldownUntil: botState.pairCooldownUntil || {},
    positionPeakReturn: botState.positionPeakReturn || {},
    lastHeldSide: botState.lastHeldSide || {},
    venuePenaltyUntil: botState.venuePenaltyUntil || {},
  };
  writeFileSync(tmpFile, `${JSON.stringify(serializable, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, stateFile);
}

async function predictedApiJson(baseUrl, apiKey, path, init = {}, fetchFn = fetch) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const method = String(init.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 3 : 2;
  let lastErr;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchFn(`${cleanBase}${path}`, {
        ...init,
        signal: AbortSignal.timeout(25_000),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...(init.headers || {}),
        },
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 320)}`);
        err.status = res.status;
        err.payload = json;
        if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
          await new Promise((r) => setTimeout(r, 350 * attempt));
          continue;
        }
        throw err;
      }
      return json;
    } catch (err) {
      lastErr = err;
      const retryableNetworkErr = !err.status || err.status === 429 || err.status >= 500;
      if (attempt < maxAttempts && retryableNetworkErr) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/** Discovers all FX instruments dynamically from `GET /v1/instruments?asset_class=fx` (with pagination). */
export async function discoverFxInstruments(baseUrl, apiKey, fetchFn = fetch) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const qs = cursor
      ? `/v1/instruments?asset_class=fx&limit=100&cursor=${encodeURIComponent(cursor)}`
      : '/v1/instruments?asset_class=fx&limit=100';
    const doc = await predictedApiJson(baseUrl, apiKey, qs, {}, fetchFn);
    if (Array.isArray(doc?.items)) items.push(...doc.items);
    if (!doc?.has_more || !doc?.next_cursor) break;
    cursor = doc.next_cursor;
  }
  return items;
}

/** Offline synthetic FX catalog used ONLY when `--dry-run` is invoked without a `CT_API_KEY`. */
export function buildSyntheticDryRunInstruments() {
  const out = [];
  for (const pair of DEFAULT_G10_PAIRS) {
    out.push({
      symbol: `${pair}.MASSIVE_FX`,
      asset_class: 'fx',
      venue: 'MASSIVE_FX',
      status: 'active',
      tradable: true,
      close_only: false,
      shortable: true,
      min_qty: '1',
      qty_increment: '1',
      price_increment: pair.endsWith('JPY') ? '0.001' : '0.00001',
    });
  }
  for (const pair of ['EUR-USD', 'GBP-USD', 'AUD-USD', 'USD-CAD', 'USD-CHF']) {
    out.push({
      symbol: `${pair}.KRAKEN`,
      asset_class: 'fx',
      venue: 'KRAKEN',
      status: 'active',
      tradable: true,
      close_only: false,
      shortable: true,
      min_qty: '5',
      qty_increment: '0.00000001',
      price_increment: '0.00001',
    });
  }
  return out;
}

/** Submits a single tagged FX market order, retrying once with the same `client_order_id` on 503 key rotation. */
async function submitTaggedFxOrder(baseUrl, apiKey, orderBody, fetchFn = fetch) {
  assertSafeFxRaceOrder(orderBody);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await predictedApiJson(
        baseUrl,
        apiKey,
        '/v1/orders',
        { method: 'POST', body: JSON.stringify(orderBody) },
        fetchFn,
      );
    } catch (err) {
      if (attempt === 1 && err.status === 503) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Order submission exhausted retries');
}

/**
 * Executes a single Meridian G10 Macro evaluation cycle.
 * In `--dry-run` mode (`runtime.dryRun === true`), NEVER sends `POST /v1/orders` (`liveOrdersSent === 0`).
 */
export async function runBotCycle(runtime, nowMs = Date.now()) {
  const {
    baseUrl,
    apiKey,
    commit8,
    dryRun,
    stateFile,
    botState,
    feedManager,
    fetchFn = fetch,
    logger = console,
  } = runtime;

  const session = evaluateFxSession(nowMs);

  // 1. Pull live account, buying_power, positions, fills, clock, and dynamic FX instruments
  let equity = 100_000;
  let buyingPower = 200_000;
  let positions = new Map();
  let instruments = [];
  let fxClock = null;
  let bindOrderIntact = null;

  if (apiKey) {
    const [account, posDoc, instList] = await Promise.all([
      predictedApiJson(baseUrl, apiKey, '/v1/account', {}, fetchFn),
      predictedApiJson(baseUrl, apiKey, '/v1/positions', {}, fetchFn),
      discoverFxInstruments(baseUrl, apiKey, fetchFn),
    ]);
    const [fillsDoc, openOrdersDoc, clockDoc] = await Promise.all([
      predictedApiJson(baseUrl, apiKey, '/v1/fills?limit=100', {}, fetchFn).catch(() => ({ items: [] })),
      predictedApiJson(baseUrl, apiKey, '/v1/orders?status=open', {}, fetchFn).catch(() => ({ items: [] })),
      predictedApiJson(baseUrl, apiKey, '/v1/clock', {}, fetchFn).catch(() => null),
    ]);

    bindOrderIntact = (openOrdersDoc?.items || []).some(
      (o) => String(o.client_order_id || '').startsWith('mf1:') && o.symbol === 'BTC-USD',
    );

    equity = Number(account?.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error(`Invalid account equity from /v1/account: ${account?.equity}`);
    }
    const rawBp = Number(account?.buying_power ?? equity * 2);
    buyingPower = Number.isFinite(rawBp) && rawBp > 0 ? rawBp : equity * 2;

    for (const p of posDoc?.items || []) {
      if (p.asset_class && p.asset_class !== 'fx') continue;
      positions.set(String(p.symbol), {
        symbol: String(p.symbol),
        asset_class: p.asset_class || 'fx',
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
        avgCost: Number(p.avg_cost ?? 0),
        markPrice: Number(p.mark_price ?? 0),
        marketValue: p.market_value !== undefined ? Number(p.market_value) : null,
        unrealizedPnl: p.unrealized_pnl !== undefined ? Number(p.unrealized_pnl) : null,
      });
    }

    const inWindowFxFills = (fillsDoc?.items || []).filter(
      (f) => f.asset_class === 'fx' && (!f.filled_at || f.filled_at >= RACE_OPENS_AT),
    ).length;
    botState.windowFills = Math.max(Number(botState.windowFills || 0), inWindowFxFills);

    fxClock = (clockDoc?.classes || []).find((c) => c.asset_class === 'fx') ?? null;
    instruments = instList;
  } else if (dryRun) {
    instruments = buildSyntheticDryRunInstruments();
  } else {
    throw new Error('CT_API_KEY is required when running without --dry-run');
  }

  const instrumentsMap = new Map(instruments.map((i) => [String(i.symbol), i]));

  // Venue clock double-lock: if live (not dry-run) and /v1/clock reports FX does not take market orders, force zero orders!
  let effectiveSession = session;
  if (!dryRun && fxClock && fxClock.takes_market_orders === false && session.canSendOrders) {
    effectiveSession = {
      ...session,
      canSendOrders: false,
      allowNewEntries: false,
      phase: 'BLACKOUT_VENUE_CLOCK_CLOSED',
      reason: `venue_clock_fx_closed (session=${fxClock.session})`,
    };
  }

  // 2. Load zero-cold-start multi-pair OHLC + cross-pair USD rate table
  const marketSnapshot = await feedManager.loadMarketSnapshot(instruments, nowMs);

  // 3. Evaluate 7-currency G10 cross-sectional strength & pair signals
  const signalReport = evaluateG10Signals(marketSnapshot);

  // 4. Run v3.0 1.50x-1.88x MPPM(gamma=10) leader planner, uncapped trailing ratchet, and order slicer
  const plan = planCycleExecution({
    session: effectiveSession,
    equity,
    buyingPower,
    positions,
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState,
    nowMs,
    dryRun,
  });

  const summaryLine = [
    `[${new Date(nowMs).toISOString()}]`,
    `ny=${session.ny.calendarDate}T${session.ny.wallTime}`,
    `fxDay=${session.fxDayKey}(#${session.splitIndex})`,
    `phase=${plan.diagnostics.mode}`,
    `eq=$${equity.toFixed(2)}`,
    `bp=$${buyingPower.toFixed(0)}`,
    `gross=${plan.diagnostics.grossTargetFrac.toFixed(2)}x`,
    `dayRet=${(plan.splitStatus.dayReturn * 100).toFixed(3)}%`,
    `peak=${(plan.splitStatus.dayPeakReturn * 100).toFixed(3)}%`,
    `lock=${plan.splitStatus.dayLockedFloorReturn !== null ? `${(plan.splitStatus.dayLockedFloorReturn * 100).toFixed(2)}%` : 'none'}`,
    `g10=${signalReport.strongestCurrency}>${signalReport.weakestCurrency}`,
    `targets=${plan.targetsBySymbol.size}`,
    `planned=${plan.plannedOrders.length}`,
    `fills=${botState.windowFills}`,
    bindOrderIntact !== null ? `bind=${bindOrderIntact ? 'OK' : 'WARN'}` : null,
    dryRun ? 'mode=DRY_RUN' : 'mode=LIVE',
  ].filter(Boolean).join(' ');
  logger.log(summaryLine);

  // In `--dry-run`, preview what a Prime London-NY (`07:00Z-19:30Z`) cycle would plan without EVER sending orders!
  let dryRunPreviewOrders = [];
  if (dryRun) {
    const previewReady = effectiveSession.canSendOrders && effectiveSession.allowNewEntries && !effectiveSession.offPrimeManageOnly;
    const previewSession = previewReady
      ? effectiveSession
      : {
          ...effectiveSession,
          isPrimeSession: true,
          canSendOrders: true,
          allowNewEntries: true,
          offPrimeManageOnly: false,
          phase: 'DRY_RUN_PRIME_LONDON_NY_PREVIEW',
          reason: 'dry_run_preview_prime_0700z_1930z',
        };
    const previewPlan = previewReady
      ? plan
      : planCycleExecution({
          session: previewSession,
          equity,
          buyingPower,
          positions,
          instrumentsMap,
          marketSnapshot,
          signalReport,
          botState: {
            ...botState,
            flipCooldownUntil: { ...botState.flipCooldownUntil },
            pairCooldownUntil: { ...(botState.pairCooldownUntil || {}) },
            positionPeakReturn: { ...(botState.positionPeakReturn || {}) },
          },
          nowMs,
          dryRun: true,
        });
    dryRunPreviewOrders = previewPlan.plannedOrders;

    dryRunPreviewOrders.forEach((ord, idx) => {
      const previewCid = `mf1.${commit8}.${botState.seq + idx + 1}`;
      logger.log(
        `[DRY-RUN 0 LIVE ORDERS] would submit ${ord.side.toUpperCase()} qty=${ord.qty} ${ord.symbol} (~$${ord.estimatedUsd.toFixed(2)}) cid=${previewCid} reason=${ord.reason} (${describeSessionTransition(effectiveSession)})`,
      );
    });
    if (runtime.persistStateInDryRun) {
      saveBotState(stateFile, botState);
    }
    return {
      dryRun: true,
      liveOrdersSent: 0,
      session: effectiveSession,
      splitStatus: plan.splitStatus,
      signalReport,
      plannedOrders: plan.plannedOrders,
      dryRunPreviewOrders,
    };
  }

  // 5. Live Order Execution (ONLY when `!dryRun && effectiveSession.canSendOrders`)
  let liveOrdersSent = 0;
  for (const ord of plan.plannedOrders) {
    botState.seq += 1;
    const clientOrderId = `mf1.${commit8}.${botState.seq}`;
    const orderRequest = {
      client_order_id: clientOrderId,
      symbol: ord.symbol,
      asset_class: 'fx',
      side: ord.side,
      type: 'market',
      qty: ord.qty,
      time_in_force: 'gtc',
    };

    try {
      const accepted = await submitTaggedFxOrder(baseUrl, apiKey, orderRequest, fetchFn);
      liveOrdersSent += 1;
      botState.ordersSubmitted = Number(botState.ordersSubmitted || 0) + 1;
      if (ord.isPaceProbe) {
        botState.lastPaceProbeAt = nowMs;
      }
      if ( Number(accepted?.order?.filled_qty ?? 0) > 0 || accepted?.order?.status === 'filled') {
        botState.windowFills = Number(botState.windowFills || 0) + 1;
      }
      logger.log(
        `[LIVE ORDER] ${ord.side.toUpperCase()} qty=${ord.qty} ${ord.symbol} (~$${ord.estimatedUsd.toFixed(2)}) cid=${clientOrderId} id=${accepted?.order?.id ?? ''} status=${accepted?.order?.status ?? 'accepted'} filled=${accepted?.order?.filled_qty ?? '?'} reason=${ord.reason}`,
      );
    } catch (err) {
      // Adaptive HTTP 422 `volume_cap` retry once with 88% of `details.max_qty` if >= $400; else 10m symbol backoff
      const reason422 = err.payload?.details?.reason;
      const maxQty422 = Number(err.payload?.details?.max_qty);
      const inst = instrumentsMap.get(ord.symbol);
      const unitUsd = marketSnapshot.quotesBySymbol.get(ord.symbol)?.unitValueUsd ?? 1;
      if (err.status === 422 && reason422 === 'volume_cap' && maxQty422 > 0 && inst) {
        const retryQty = formatInstrumentQty(maxQty422 * 0.88, inst.qty_increment, inst.min_qty);
        if (retryQty && Number(retryQty) * unitUsd >= 400) {
          botState.seq += 1;
          const retryCid = `mf1.${commit8}.${botState.seq}`;
          try {
            const retryAcc = await submitTaggedFxOrder(
              baseUrl,
              apiKey,
              { ...orderRequest, client_order_id: retryCid, qty: retryQty },
              fetchFn,
            );
            liveOrdersSent += 1;
            botState.ordersSubmitted = Number(botState.ordersSubmitted || 0) + 1;
            if (Number(retryAcc?.order?.filled_qty ?? 0) > 0 || retryAcc?.order?.status === 'filled') {
              botState.windowFills = Number(botState.windowFills || 0) + 1;
            }
            logger.log(
              `[LIVE ORDER RETRY] ${ord.side.toUpperCase()} qty=${retryQty} ${ord.symbol} cid=${retryCid} status=${retryAcc?.order?.status ?? 'accepted'}`,
            );
            continue;
          } catch {
            // Fall through to symbol backoff
          }
        }
      }
      if (err.status === 422 || err.status === 503) {
        botState.venuePenaltyUntil[ord.symbol] = nowMs + 10 * 60 * 1000;
      }
      logger.error(`[ORDER REFUSED] ${ord.symbol} cid=${clientOrderId}: ${err.message}`);
    }
  }

  saveBotState(stateFile, botState);
  return {
    dryRun: false,
    liveOrdersSent,
    session: effectiveSession,
    splitStatus: plan.splitStatus,
    signalReport,
    plannedOrders: plan.plannedOrders,
  };
}

function resolveRuntimeApiKey() {
  const direct = process.env.CT_API_KEY?.trim();
  if (direct) return direct;
  const vaultFile = process.env.PREDICTED_VAULT_FILE?.trim();
  if (vaultFile && existsSync(vaultFile)) {
    try {
      const doc = JSON.parse(readFileSync(vaultFile, 'utf8'));
      return String(doc?.api_key || '').trim();
    } catch {
      return '';
    }
  }
  return '';
}

async function main() {
  const flags = parseCliFlags();
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg';
  const apiKey = resolveRuntimeApiKey();
  const rawCommit8 = (process.env.RACE_COMMIT8?.trim() || (flags.dryRun ? '00000000' : '')).toLowerCase();

  if (!flags.dryRun && !apiKey) {
    throw new Error('Missing required CT_API_KEY (or PREDICTED_VAULT_FILE)');
  }
  if (!COMMIT8_RE.test(rawCommit8)) {
    throw new Error('RACE_COMMIT8 must be 8 hexadecimal characters from your submitted commit SHA');
  }

  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC || '45'));
  const explicitStateEnv = Boolean(process.env.BOT_STATE_FILE?.trim());
  const stateFile = resolve(process.env.BOT_STATE_FILE?.trim() || '.bot-state.json');
  const botState = loadBotState(stateFile);
  const feedManager = new FxFeedManager();

  const runtime = {
    baseUrl,
    apiKey,
    commit8: rawCommit8,
    dryRun: flags.dryRun,
    persistStateInDryRun: explicitStateEnv,
    stateFile,
    botState,
    feedManager,
  };

  let stopping = false;
  const onSignal = (sigName) => {
    stopping = true;
    if (!flags.dryRun || explicitStateEnv) {
      try {
        saveBotState(stateFile, botState);
      } catch {
        // Ignore shutdown write errors
      }
    }
    console.log(`[meridian-london-ny-fx] received ${sigName}, state flushed cleanly.`);
    process.exit(0);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));

  console.log(
    `[meridian-london-ny-fx v3.0] starting (mode=${flags.dryRun ? 'DRY_RUN' : 'LIVE'}, commit8=${rawCommit8}, pollSec=${pollSec}, stateFile=${stateFile})`,
  );

  while (!stopping) {
    try {
      await runBotCycle(runtime, Date.now());
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (flags.dryRun || flags.once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[meridian-london-ny-fx] fatal: ${err.message}`);
    process.exit(1);
  });
}
