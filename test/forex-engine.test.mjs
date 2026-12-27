import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  computeDeterministicBindNonce,
  encodeLowerBase32,
  runSandboxEntrypoint,
  validatePredictedBindBytes,
} from '../main.ts';
import { evaluateFxSession, getFxTradingDayKey, getNewYorkParts } from '../src/calendar.mjs';
import { buildUsdRateTable, FxFeedManager, synthesizeCrossBars, unitValueUsd } from '../src/feeds.mjs';
import {
  assertSafeFxRaceOrder,
  canTouchOpenOrder,
  computeMppmScore,
  computePositionUsdBeta,
  evaluateDailySplitRisk,
  formatInstrumentQty,
  planCycleExecution,
  projectTargetsToRiskCaps,
} from '../src/risk.mjs';
import {
  computeKaufmanEfficiencyRatio,
  computeWilderRsi,
  evaluateG10Signals,
} from '../src/signals.mjs';
import { buildSyntheticDryRunInstruments, runBotCycle } from '../src/bot.mjs';

function makeTrendingBars(startPrice, stepPct, count = 56, startMs = Date.UTC(2026, 11, 28, 12, 0, 0), stepMs = 900_000) {
  const bars = [];
  let p = startPrice;
  for (let i = 0; i < count; i += 1) {
    const open = p;
    // Healthy sustained trend with periodic pullbacks so Wilder RSI(14) sits ~63-66 (non-exhausted) and ER >= 0.35
    const mod = i % 3 === 1 ? -0.58 * stepPct : stepPct;
    const close = open * (1 + mod);
    const high = Math.max(open, close) * 1.0003;
    const low = Math.min(open, close) * 0.9997;
    bars.push({ t: startMs + i * stepMs, open, high, low, close, volume: 1000 });
    p = close;
  }
  return bars;
}

test('17:00 America/New_York FX trading-day split clock and blackout windows', () => {
  // Sunday Dec 27, 2026 15:00 EST (20:00 UTC) -> pre-open blackout
  const preOpen = evaluateFxSession('2026-12-27T20:00:00Z');
  assert.equal(preOpen.ny.calendarDate, '2026-12-27');
  assert.equal(preOpen.ny.hour, 15);
  assert.equal(preOpen.canSendOrders, false);
  assert.equal(preOpen.phase, 'BLACKOUT_PRE_OPEN');

  // Sunday Dec 27, 2026 17:20 EST (22:20 UTC) -> active Split #1 (2026-12-28)
  const sunOpen = evaluateFxSession('2026-12-27T22:20:00Z');
  assert.equal(sunOpen.fxDayKey, '2026-12-28');
  assert.equal(sunOpen.splitIndex, 1);
  assert.equal(sunOpen.canSendOrders, true);
  assert.equal(sunOpen.allowNewEntries, true);

  // Monday Dec 28, 2026 16:55 EST (21:55 UTC) -> daily rollover blackout (16:52 - 17:17 NY)
  const rollover = evaluateFxSession('2026-12-28T21:55:00Z');
  assert.equal(rollover.canSendOrders, false);
  assert.equal(rollover.phase, 'BLACKOUT_DAILY_ROLLOVER');

  // Monday Dec 28, 2026 17:05 EST (22:05 UTC) -> already flipped to Split #2 (2026-12-29), still in rollover blackout
  const postCutBlackout = evaluateFxSession('2026-12-28T22:05:00Z');
  assert.equal(postCutBlackout.fxDayKey, '2026-12-29');
  assert.equal(postCutBlackout.splitIndex, 2);
  assert.equal(postCutBlackout.canSendOrders, false);

  // Wednesday Dec 30, 2026 16:35 EST (21:35 UTC) -> 3x Wednesday swap rollover flatten guard
  const wedSwap = evaluateFxSession('2026-12-30T21:35:00Z');
  assert.equal(wedSwap.canSendOrders, true);
  assert.equal(wedSwap.flattenTripleSwap, true);
  assert.equal(wedSwap.allowNewEntries, false);

  // Thursday Dec 31, 2026 16:35 EST (21:35 UTC) -> pre-holiday full flatten before 16:45 NY
  const thuPreHoliday = evaluateFxSession('2026-12-31T21:35:00Z');
  assert.equal(thuPreHoliday.canSendOrders, true);
  assert.equal(thuPreHoliday.flattenAll, true);

  // Friday Jan 1, 2027 12:00 EST (17:00 UTC) -> New Year's Day holiday closure
  const newYears = evaluateFxSession('2027-01-01T17:00:00Z');
  assert.equal(newYears.canSendOrders, false);
  assert.equal(newYears.phase, 'BLACKOUT_HOLIDAY_WEEKEND');

  // Monday Jan 4, 2027 16:50 EST (21:50 UTC) -> final deadline close
  const finalClose = evaluateFxSession('2027-01-04T21:50:00Z');
  assert.equal(finalClose.canSendOrders, false);
  assert.equal(finalClose.phase, 'BLACKOUT_FINAL_CLOSE');
});

test('Universal cross-pair USD unit conversion (majors, USD-base, EUR-JPY, EUR-GBP)', () => {
  const rates = buildUsdRateTable({
    'EUR-USD': 1.07,
    'GBP-USD': 1.28,
    'AUD-USD': 0.65,
    'USD-CAD': 1.43,
    'USD-CHF': 0.86,
    'USD-JPY': 161.5,
  });

  assert.equal(unitValueUsd('EUR-USD.KRAKEN', 1.07, rates), 1.07);
  assert.equal(unitValueUsd('USD-CAD.MASSIVE_FX', 1.43, rates), 1.0);
  assert.equal(unitValueUsd('USD-JPY.MASSIVE_FX', 161.5, rates), 1.0);
  // Cross pairs never throw: 1 unit of EUR-JPY or EUR-GBP has base EUR -> worth EUR/USD ($1.07)
  assert.ok(Math.abs(unitValueUsd('EUR-JPY.MASSIVE_FX', 172.805, rates) - 1.07) < 1e-9);
  assert.ok(Math.abs(unitValueUsd('EUR-GBP.MASSIVE_FX', 0.8359375, rates) - 1.07) < 1e-9);
});

test('Exact qty_increment / min_qty formatting for MASSIVE_FX ("1") and KRAKEN ("0.00000001")', () => {
  assert.equal(formatInstrumentQty(7476.89, '1', '1'), '7476');
  assert.equal(formatInstrumentQty(0.95, '1', '1'), null);
  assert.equal(formatInstrumentQty(7476.123456789, '0.00000001', '4'), '7476.12345678');
  assert.equal(formatInstrumentQty(3.99999999, '0.00000001', '4'), null);
  assert.equal(formatInstrumentQty(12.38, '0.05', '10'), '12.35');
});

test('MPPM(gamma=10) risk polytope projection: <= 22% pair, <= 0.85x gross, <= 0.35x net USD beta', () => {
  const equity = 100_000;
  // Four aggressive pro-USD positions: short EUR-USD (-30k => +30k USD), short GBP-USD (-30k => +30k USD),
  // long USD-JPY (+30k => +30k USD), long USD-CAD (+30k => +30k USD) => raw +120k USD beta!
  const raw = new Map([
    ['EUR-USD.MASSIVE_FX', -30_000],
    ['GBP-USD.MASSIVE_FX', -30_000],
    ['USD-JPY.MASSIVE_FX', 30_000],
    ['USD-CAD.MASSIVE_FX', 30_000],
  ]);

  const projected = projectTargetsToRiskCaps(raw, equity);
  let gross = 0;
  let netUsd = 0;
  for (const [sym, val] of projected.entries()) {
    assert.ok(Math.abs(val) <= 22_000 + 1e-6, `pair ${sym} exceeded 22% cap: ${val}`);
    gross += Math.abs(val);
    netUsd += computePositionUsdBeta(sym, val);
  }
  assert.ok(gross <= 85_000 + 1e-6, `gross ${gross} exceeded 0.85x cap`);
  assert.ok(Math.abs(netUsd) <= 35_000 + 1e-6, `net USD beta ${netUsd} exceeded 0.35x cap`);
});

test('17:00 NY daily split -0.24% hard stop and 4-tier profit-lock ratchet', () => {
  const state = {};
  // Day 1 open at $100,000
  let s = evaluateDailySplitRisk(state, '2026-12-28', 100_000);
  assert.equal(s.dayHalted, false);

  // Reach Tier 2 (+0.26% => locks +0.15%)
  s = evaluateDailySplitRisk(state, '2026-12-28', 100_260);
  assert.equal(s.dayLockedFloorReturn, 0.0015);
  assert.equal(s.dayHalted, false);

  // Reach Tier 4 (+0.88% => locks +0.62%)
  s = evaluateDailySplitRisk(state, '2026-12-28', 100_880);
  assert.equal(s.dayLockedFloorReturn, 0.0062);

  // Pull back to +0.61% => triggers profit-lock ratchet halt!
  s = evaluateDailySplitRisk(state, '2026-12-28', 100_610);
  assert.equal(s.dayHalted, true);
  assert.match(s.dayHaltReason, /profit_lock_ratchet_hit/);

  // Next 17:00 NY split ('2026-12-29') resets halt and anchors new dayOpenEquity = 100,610
  s = evaluateDailySplitRisk(state, '2026-12-29', 100_610);
  assert.equal(s.dayHalted, false);
  assert.equal(s.dayOpenEquity, 100_610);

  // -0.25% drawdown triggers -0.24% daily hard stop
  s = evaluateDailySplitRisk(state, '2026-12-29', 100_610 * (1 - 0.0025));
  assert.equal(s.dayHalted, true);
  assert.match(s.dayHaltReason, /daily_hard_stop_hit/);
});

test('G10 cross-sectional factor, flip close + 20m cooldown, <= $8k slicing, and triple-lock bind guard', () => {
  // Construct deterministic multi-pair snapshot where EUR & GBP trend up and JPY & CHF trend down
  const pairsConfig = [
    ['EUR-USD', 1.06, 0.0007, 1.1],
    ['GBP-USD', 1.27, 0.0006, 1.2],
    ['AUD-USD', 0.65, 0.0001, 1.4],
    ['USD-CAD', 1.43, 0.0002, 1.3],
    ['USD-CHF', 0.86, 0.0006, 1.5],
    ['USD-JPY', 160.0, 0.0008, 1.4],
    ['EUR-JPY', 169.6, 0.0011, 1.8],
    ['EUR-GBP', 0.835, 0.0001, 1.5],
  ];

  const quotesByPair = new Map();
  const quotesBySymbol = new Map();
  const priceMap = {};
  for (const [pair, start, step] of pairsConfig) {
    const bars15m = makeTrendingBars(start, step, 56);
    priceMap[pair] = bars15m[bars15m.length - 1].close;
  }
  const usdRates = buildUsdRateTable(priceMap);

  const instrumentsMap = new Map();
  for (const [pair, start, step, spreadBps] of pairsConfig) {
    const bars15m = makeTrendingBars(start, step, 56);
    const bars1h = makeTrendingBars(start, step * 1.6, 48);
    const mid = bars15m[bars15m.length - 1].close;
    const [base, quote] = pair.split('-');
    const symbol = `${pair}.MASSIVE_FX`;
    const snap = {
      symbol,
      pair,
      base,
      quote,
      venue: 'MASSIVE_FX',
      mid,
      bid: mid * (1 - spreadBps / 20_000),
      ask: mid * (1 + spreadBps / 20_000),
      spreadBps,
      unitValueUsd: unitValueUsd(symbol, mid, usdRates),
      bars15m,
      bars1h,
      source: 'mock',
    };
    quotesByPair.set(pair, snap);
    quotesBySymbol.set(symbol, snap);
    instrumentsMap.set(symbol, {
      symbol,
      asset_class: 'fx',
      venue: 'MASSIVE_FX',
      status: 'active',
      tradable: true,
      close_only: false,
      shortable: true,
      min_qty: '1',
      qty_increment: '1',
      price_increment: '0.00001',
    });
  }

  const marketSnapshot = { asOfMs: Date.now(), usdRates, quotesByPair, quotesBySymbol };
  const signalReport = evaluateG10Signals(marketSnapshot);

  assert.equal(signalReport.strongestCurrency, 'EUR');
  assert.equal(signalReport.weakestCurrency, 'JPY');

  // Suppose we hold an opposing SHORT position on EUR-JPY.MASSIVE_FX (-5000 EUR):
  // Planner MUST close to 0 first (buy 5000), NEVER flip directly to long, and set 20m cooldown!
  const nowMs = Date.parse('2026-12-28T15:00:00Z');
  const session = evaluateFxSession(nowMs);
  const botState = { windowFills: 5, flipCooldownUntil: {} };
  const positions = new Map([
    ['EUR-JPY.MASSIVE_FX', { symbol: 'EUR-JPY.MASSIVE_FX', asset_class: 'fx', qty: -5000, qtyText: '-5000' }],
  ]);

  const plan1 = planCycleExecution({
    session,
    equity: 100_000,
    positions,
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState,
    nowMs,
  });

  const eurJpyOrder = plan1.plannedOrders.find((o) => o.symbol === 'EUR-JPY.MASSIVE_FX');
  assert.ok(eurJpyOrder, 'Expected closing order on EUR-JPY');
  assert.equal(eurJpyOrder.side, 'buy');
  assert.equal(eurJpyOrder.qty, '5000');
  assert.equal(eurJpyOrder.isReduce, true);
  assert.ok(botState.flipCooldownUntil['EUR-JPY'] > nowMs, 'Expected 20m flip cooldown set');

  // Every planned order slice must be <= $8,000 USD
  for (const ord of plan1.plannedOrders) {
    assert.ok(ord.estimatedUsd <= 8_160, `Slice exceeded $8k cap: ${ord.estimatedUsd}`);
  }

  // Next cycle 5 minutes later (flat on EUR-JPY, inside 20m flip cooldown): EUR-JPY cannot open yet!
  const plan2 = planCycleExecution({
    session: evaluateFxSession(nowMs + 5 * 60_000),
    equity: 100_000,
    positions: new Map(),
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState,
    nowMs: nowMs + 5 * 60_000,
  });
  assert.equal(
    plan2.plannedOrders.find((o) => o.symbol === 'EUR-JPY.MASSIVE_FX'),
    undefined,
    '20m flip cooldown must block immediate re-entry on opposite side',
  );

  // Triple-lock bind order guard tests
  assert.equal(canTouchOpenOrder({ client_order_id: 'mf1:q6npizcystr2jna5br2mgjxvljy3dlexzdpnoap7', asset_class: 'crypto', symbol: 'BTC-USD' }), false);
  assert.throws(() => assertSafeFxRaceOrder({
    client_order_id: 'mf1:q6npizcystr2jna5br2mgjxvljy3dlexzdpnoap7',
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    qty: '0.0001',
  }));
  assert.equal(assertSafeFxRaceOrder({
    client_order_id: 'mf1.deadbeef.101',
    symbol: 'EUR-USD.MASSIVE_FX',
    asset_class: 'fx',
    side: 'buy',
    qty: '5000',
  }), true);

  // MPPM(gamma=10) steady low-variance splits beat volatile high-drawdown splits
  const steadyMppm = computeMppmScore([0.0025, 0.0024, 0.0026, 0.0022, 0.0025], 10, 260);
  const boomBustMppm = computeMppmScore([0.018, -0.025, 0.015, -0.018, 0.022], 10, 260);
  assert.ok(steadyMppm > 0.55, `Expected steady MPPM > 0.55, got ${steadyMppm}`);
  assert.ok(steadyMppm > boomBustMppm, 'Steady returns must outrank volatile boom-bust under gamma=10');
  assert.equal(computeMppmScore([0.01, 0.01], 10, 260, true), -100);
});

test('Dry-run cycle sends ZERO live orders even with mock API key', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'meridian-fx-test-'));
  try {
    let postOrdersCalled = 0;
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'POST' && u.includes('/v1/orders')) {
        postOrdersCalled += 1;
      }
      if (u.includes('/v1/account')) {
        return new Response(JSON.stringify({ equity: '100000' }), { status: 200 });
      }
      if (u.includes('/v1/positions') || u.includes('/v1/fills')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (u.includes('/v1/clock')) {
        return new Response(JSON.stringify({
          time: '2026-12-28T15:00:00Z',
          classes: [{ asset_class: 'fx', session: 'regular', open: true, takes_market_orders: true }],
        }), { status: 200 });
      }
      if (u.includes('/v1/instruments')) {
        return new Response(JSON.stringify({ items: buildSyntheticDryRunInstruments(), has_more: false }), { status: 200 });
      }
      throw new Error(`Unexpected URL in mockFetch: ${u}`);
    };

    const mockFeed = {
      async loadMarketSnapshot(instruments, nowMs) {
        const quotesBySymbol = new Map();
        const quotesByPair = new Map();
        for (const inst of instruments) {
          const [base, quote] = inst.symbol.split('.')[0].split('-');
          const pair = `${base}-${quote}`;
          const bars15m = makeTrendingBars(1.1, pair === 'EUR-USD' ? 0.0007 : 0.0001, 52);
          const bars1h = makeTrendingBars(1.1, pair === 'EUR-USD' ? 0.0011 : 0.0001, 48);
          const mid = bars15m[bars15m.length - 1].close;
          const snap = {
            symbol: inst.symbol,
            pair,
            base,
            quote,
            venue: inst.venue,
            mid,
            bid: mid * 0.99995,
            ask: mid * 1.00005,
            spreadBps: 1.0,
            unitValueUsd: quote === 'USD' ? mid : 1.0,
            bars15m,
            bars1h,
            source: 'mock',
          };
          quotesBySymbol.set(inst.symbol, snap);
          if (!quotesByPair.has(pair)) quotesByPair.set(pair, snap);
        }
        return { asOfMs: nowMs, usdRates: new Map([['USD', 1], ['EUR', 1.12]]), quotesBySymbol, quotesByPair };
      },
    };

    const res = await runBotCycle(
      {
        baseUrl: 'https://api.predicted.gg',
        apiKey: 'mock_test_token',
        commit8: '1234abcd',
        dryRun: true,
        stateFile: join(tmpDir, 'state.json'),
        botState: { seq: 100, windowFills: 0 },
        feedManager: mockFeed,
        fetchFn: mockFetch,
        logger: { log() {}, error() {} },
      },
      Date.parse('2026-12-28T15:00:00Z'),
    );

    assert.equal(res.liveOrdersSent, 0);
    assert.equal(postOrdersCalled, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Holiday pre-close multi-slice flatten, Wed 3x swap flatten, close_only reduction, and pace helper', () => {
  const quotesBySymbol = new Map();
  const quotesByPair = new Map();
  const instrumentsMap = new Map();

  for (const [pair, mid, step] of [
    ['EUR-USD', 1.07, 0.00005],
    ['GBP-USD', 1.28, 0.00005],
    ['USD-JPY', 161.5, 0.00005],
  ]) {
    const symbol = `${pair}.MASSIVE_FX`;
    const [base, quote] = pair.split('-');
    const bars15m = makeTrendingBars(mid, step, 52);
    const bars1h = makeTrendingBars(mid, step, 48);
    const snap = {
      symbol,
      pair,
      base,
      quote,
      venue: 'MASSIVE_FX',
      mid,
      bid: mid * 0.99995,
      ask: mid * 1.00005,
      spreadBps: 1.0,
      unitValueUsd: quote === 'USD' ? mid : 1.0,
      bars15m,
      bars1h,
      source: 'mock',
    };
    quotesBySymbol.set(symbol, snap);
    quotesByPair.set(pair, snap);
    instrumentsMap.set(symbol, {
      symbol,
      asset_class: 'fx',
      venue: 'MASSIVE_FX',
      status: 'active',
      tradable: true,
      close_only: false,
      shortable: true,
      min_qty: '1',
      qty_increment: '1',
      price_increment: '0.00001',
    });
  }

  const marketSnapshot = {
    asOfMs: Date.now(),
    usdRates: new Map([['USD', 1], ['EUR', 1.07], ['GBP', 1.28], ['JPY', 1 / 161.5]]),
    quotesBySymbol,
    quotesByPair,
  };
  const signalReport = evaluateG10Signals(marketSnapshot);

  // 1. Thursday Dec 31 16:35 NY: $20,000 open position must flatten 100% in <= $8,000 slices in ONE cycle!
  const thuFlattenSession = evaluateFxSession('2026-12-31T21:35:00Z');
  const held20k = new Map([
    ['USD-JPY.MASSIVE_FX', { symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', qty: 20_000, qtyText: '20000' }],
  ]);
  const thuPlan = planCycleExecution({
    session: thuFlattenSession,
    equity: 100_000,
    positions: held20k,
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState: { windowFills: 12 },
    nowMs: Date.parse('2026-12-31T21:35:00Z'),
  });
  assert.equal(thuPlan.plannedOrders.length, 3, 'Expected 3 slices ($8k + $8k + $4k) to flatten $20k cleanly');
  const totalClosedQty = thuPlan.plannedOrders.reduce((acc, o) => acc + Number(o.qty), 0);
  assert.equal(totalClosedQty, 20_000);
  for (const ord of thuPlan.plannedOrders) {
    assert.equal(ord.side, 'sell');
    assert.ok(ord.estimatedUsd <= 8_000 + 1e-6);
  }

  // 2. Wednesday Dec 30 16:35 NY 3x swap guard: negative-carry SHORT USD-JPY (-6000) is flattened before 16:45 NY
  const wedSession = evaluateFxSession('2026-12-30T21:35:00Z');
  const negCarryPos = new Map([
    ['USD-JPY.MASSIVE_FX', { symbol: 'USD-JPY.MASSIVE_FX', asset_class: 'fx', qty: -6_000, qtyText: '-6000' }],
  ]);
  const wedPlan = planCycleExecution({
    session: wedSession,
    equity: 100_000,
    positions: negCarryPos,
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState: { windowFills: 10 },
    nowMs: Date.parse('2026-12-30T21:35:00Z'),
  });
  assert.equal(wedPlan.plannedOrders.length, 1);
  assert.equal(wedPlan.plannedOrders[0].side, 'buy');
  assert.equal(wedPlan.plannedOrders[0].qty, '6000');

  // 3. Close-only / delisted instrument may only be reduced/closed, never opened
  instrumentsMap.get('GBP-USD.MASSIVE_FX').close_only = true;
  const closeOnlyPlan = planCycleExecution({
    session: evaluateFxSession('2026-12-29T15:00:00Z'),
    equity: 100_000,
    positions: new Map([
      ['GBP-USD.MASSIVE_FX', { symbol: 'GBP-USD.MASSIVE_FX', asset_class: 'fx', qty: 3000, qtyText: '3000' }],
    ]),
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState: { windowFills: 14 },
    nowMs: Date.parse('2026-12-29T15:00:00Z'),
  });
  const gbpOrder = closeOnlyPlan.plannedOrders.find((o) => o.symbol === 'GBP-USD.MASSIVE_FX');
  assert.ok(gbpOrder);
  assert.equal(gbpOrder.side, 'sell');
  assert.equal(gbpOrder.isReduce, true);

  // 4. Pace helper triggers low-variance $350 scout fill on Day 4 when flat with 0 fills and quiet market
  const pacePlan = planCycleExecution({
    session: evaluateFxSession('2026-12-31T15:00:00Z'),
    equity: 100_000,
    positions: new Map(),
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState: { windowFills: 0, lastPaceProbeAt: 0 },
    nowMs: Date.parse('2026-12-31T15:00:00Z'),
  });
  assert.equal(pacePlan.plannedOrders.length, 1);
  assert.equal(pacePlan.plannedOrders[0].isPaceProbe, true);
  assert.ok(pacePlan.plannedOrders[0].estimatedUsd <= 400);
});

test('main.ts validates real PREDICTED.json and produces byte-identical output across 2 runs', () => {
  const repoRoot = resolve('.');
  const out1 = mkdtempSync(join(tmpdir(), 'meridian-out1-'));
  const out2 = mkdtempSync(join(tmpdir(), 'meridian-out2-'));
  try {
    const p1 = runSandboxEntrypoint(repoRoot, out1);
    const p2 = runSandboxEntrypoint(repoRoot, out2);
    const b1 = readFileSync(p1);
    const b2 = readFileSync(p2);
    const orig = readFileSync(join(repoRoot, 'PREDICTED.json'));
    assert.equal(Buffer.compare(b1, b2), 0, '2 runs must be byte-identical');
    assert.equal(Buffer.compare(b1, orig), 0, 'Output must match signed PREDICTED.json byte-for-byte');

    // Verify deterministic bind nonce matches live agent in PREDICTED.json
    const parsed = validatePredictedBindBytes(orig, '01a26057-3570-7341-bba7-db4fc684b2f8');
    assert.equal(parsed.handle, 'meridian-g10-macro');
    assert.equal(
      computeDeterministicBindNonce(
        'predicted-forex-week-01',
        '01a26057-3570-7341-bba7-db4fc684b2f8',
        parsed.order.agent_id,
      ),
      parsed.order.client_order_id,
    );
  } finally {
    rmSync(out1, { recursive: true, force: true });
    rmSync(out2, { recursive: true, force: true });
  }
});
