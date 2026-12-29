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
import {
  buildUsdRateTable,
  FxFeedManager,
  pairUsdPerUnit,
  qtyToUsd,
  synthesizeCrossBars,
  unitValueUsd,
} from '../src/feeds.mjs';
import {
  assertSafeFxRaceOrder,
  canTouchOpenOrder,
  computeMppmScore,
  computePositionUsdBeta,
  evaluateDailySplitRisk,
  formatInstrumentQty,
  planCycleExecution,
  projectTargetsToRiskCaps,
  usdToQty,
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
    // Clean institutional trend: Wilder RSI(14) ~68 (<= 72 non-exhausted) and Kaufman ER ~0.38 (>= 0.34 v2 gate)
    const mod = i % 4 === 2 ? -1.35 * stepPct : stepPct;
    const close = open * (1 + mod);
    const high = Math.max(open, close) * 1.0003;
    const low = Math.min(open, close) * 0.9997;
    bars.push({ t: startMs + i * stepMs, open, high, low, close, volume: 1000 });
    p = close;
  }
  return bars;
}

test('17:00 NY split clock, 07:00Z-19:30Z Prime London/NY window, and 16:40-17:20 NY rollover shield', () => {
  // Sunday Dec 27, 2026 15:00 EST (20:00 UTC) -> pre-open blackout
  const preOpen = evaluateFxSession('2026-12-27T20:00:00Z');
  assert.equal(preOpen.ny.calendarDate, '2026-12-27');
  assert.equal(preOpen.canSendOrders, false);
  assert.equal(preOpen.phase, 'BLACKOUT_PRE_OPEN');

  // Monday Dec 28, 2026 04:15 UTC (23:15 Sun EST) -> dead Asian off-prime guard (ZERO new entries!)
  const asianDeadHours = evaluateFxSession('2026-12-28T04:15:00Z');
  assert.equal(asianDeadHours.fxDayKey, '2026-12-28');
  assert.equal(asianDeadHours.splitIndex, 1);
  assert.equal(asianDeadHours.canSendOrders, true);
  assert.equal(asianDeadHours.isPrimeSession, false);
  assert.equal(asianDeadHours.allowNewEntries, false);
  assert.equal(asianDeadHours.offPrimeManageOnly, true);
  assert.equal(asianDeadHours.phase, 'OFF_PRIME_ASIAN_GUARD');

  // Monday Dec 28, 2026 13:30 UTC (08:30 EST London-NY overlap) -> Prime active trading!
  const primeOverlap = evaluateFxSession('2026-12-28T13:30:00Z');
  assert.equal(primeOverlap.isPrimeSession, true);
  assert.equal(primeOverlap.canSendOrders, true);
  assert.equal(primeOverlap.allowNewEntries, true);
  assert.equal(primeOverlap.phase, 'ACTIVE_PRIME_LONDON_NY');

  // Monday Dec 28, 2026 16:45 EST (21:45 UTC) -> expanded 16:40 - 17:20 NY rollover shield
  const rollover = evaluateFxSession('2026-12-28T21:45:00Z');
  assert.equal(rollover.canSendOrders, false);
  assert.equal(rollover.phase, 'BLACKOUT_DAILY_ROLLOVER');

  // Monday Dec 28, 2026 17:19 EST (22:19 UTC) -> flipped to Split #2 (2026-12-29), still shielded through 17:20 NY
  const postCutBlackout = evaluateFxSession('2026-12-28T22:19:00Z');
  assert.equal(postCutBlackout.fxDayKey, '2026-12-29');
  assert.equal(postCutBlackout.splitIndex, 2);
  assert.equal(postCutBlackout.canSendOrders, false);

  // Wednesday Dec 30, 2026 16:25 EST (21:25 UTC) -> 3x Wednesday swap rollover flatten guard (before 16:40 NY)
  const wedSwap = evaluateFxSession('2026-12-30T21:25:00Z');
  assert.equal(wedSwap.canSendOrders, true);
  assert.equal(wedSwap.flattenTripleSwap, true);
  assert.equal(wedSwap.allowNewEntries, false);

  // Thursday Dec 31, 2026 16:25 EST (21:25 UTC) -> pre-holiday full flatten before 16:40 NY
  const thuPreHoliday = evaluateFxSession('2026-12-31T21:25:00Z');
  assert.equal(thuPreHoliday.canSendOrders, true);
  assert.equal(thuPreHoliday.flattenAll, true);

  // Friday Jan 1, 2027 12:00 EST (17:00 UTC) -> New Year's Day holiday closure
  const newYears = evaluateFxSession('2027-01-01T17:00:00Z');
  assert.equal(newYears.canSendOrders, false);
  assert.equal(newYears.phase, 'BLACKOUT_HOLIDAY_WEEKEND');

  // Monday Jan 4, 2027 16:45 EST (21:45 UTC) -> final deadline close
  const finalClose = evaluateFxSession('2027-01-04T21:45:00Z');
  assert.equal(finalClose.canSendOrders, false);
  assert.equal(finalClose.phase, 'BLACKOUT_FINAL_CLOSE');
});

test('Exact usd -> qty -> usd round-trip across USD-CAD, USD-CHF, USD-JPY, EUR-USD, EUR-GBP with ZERO ping-pong', () => {
  const rates = buildUsdRateTable({
    'EUR-USD': 1.0668,
    'GBP-USD': 1.2770,
    'AUD-USD': 0.6512,
    'USD-CAD': 1.4365,
    'USD-CHF': 0.8657,
    'USD-JPY': 161.80,
  });

  assert.equal(pairUsdPerUnit('EUR-USD.MASSIVE_FX', 1.0668, rates), 1.0668);
  assert.equal(pairUsdPerUnit('USD-CAD.MASSIVE_FX', 1.4365, rates), 1.0);
  assert.equal(pairUsdPerUnit('USD-CHF.MASSIVE_FX', 0.8657, rates), 1.0);
  assert.equal(pairUsdPerUnit('USD-JPY.MASSIVE_FX', 161.80, rates), 1.0);
  assert.ok(Math.abs(pairUsdPerUnit('EUR-GBP.MASSIVE_FX', 0.8354, rates) - 1.0668) < 1e-9);
  assert.ok(Math.abs(pairUsdPerUnit('EUR-JPY.MASSIVE_FX', 172.60, rates) - 1.0668) < 1e-9);

  // Round-trip usd -> qty -> usd within 0.03% across all 3 pair families on both MASSIVE_FX ("1") and KRAKEN ("0.00000001")
  const roundTripCases = [
    ['USD-CAD.MASSIVE_FX', 1.4365, '1', '1'],
    ['USD-CHF.MASSIVE_FX', 0.8657, '1', '1'],
    ['USD-JPY.MASSIVE_FX', 161.80, '1', '1'],
    ['EUR-USD.MASSIVE_FX', 1.0668, '1', '1'],
    ['EUR-USD.KRAKEN', 1.0668, '0.00000001', '4'],
    ['GBP-USD.MASSIVE_FX', 1.2770, '1', '1'],
    ['AUD-USD.MASSIVE_FX', 0.6512, '1', '1'],
    ['EUR-GBP.MASSIVE_FX', 0.8354, '1', '1'],
    ['EUR-JPY.MASSIVE_FX', 172.60, '1', '1'],
  ];

  for (const [symbol, mid, inc, minQ] of roundTripCases) {
    const qtyStr = usdToQty(symbol, 5_000, mid, rates, inc, minQ);
    assert.ok(qtyStr, `Expected valid qty for ${symbol}`);
    const backUsd = qtyToUsd(symbol, Number(qtyStr), mid, rates);
    const errPct = Math.abs(backUsd - 5_000) / 5_000;
    assert.ok(errPct <= 0.0003, `${symbol} round-trip drift too large: got $${backUsd} (${(errPct * 100).toFixed(4)}%)`);
  }

  // Verify live predicted.gg USD-CAD position ("qty": "8800", "market_value": "8800") produces ZERO ping-pong across cycles!
  const bars15m = makeTrendingBars(1.4320, 0.0006, 56);
  const bars1h = makeTrendingBars(1.4280, 0.0009, 48);
  const mid = bars15m[bars15m.length - 1].close;
  const snap = {
    symbol: 'USD-CAD.MASSIVE_FX',
    pair: 'USD-CAD',
    base: 'USD',
    quote: 'CAD',
    venue: 'MASSIVE_FX',
    mid,
    bid: mid * (1 - 0.8 / 20_000),
    ask: mid * (1 + 0.8 / 20_000),
    spreadBps: 0.8,
    unitValueUsd: 1.0,
    bars15m,
    bars1h,
    source: 'mock',
  };
  const marketSnapshot = {
    asOfMs: Date.parse('2026-12-29T13:00:00Z'),
    usdRates: rates,
    quotesByPair: new Map([['USD-CAD', snap]]),
    quotesBySymbol: new Map([['USD-CAD.MASSIVE_FX', snap]]),
  };
  const signalReport = evaluateG10Signals(marketSnapshot);
  const instrumentsMap = new Map([
    ['USD-CAD.MASSIVE_FX', { symbol: 'USD-CAD.MASSIVE_FX', asset_class: 'fx', status: 'active', tradable: true, close_only: false, min_qty: '1', qty_increment: '1' }],
  ]);

  // Position already built to $8,500 (within 25% deadband of $8,800-$10,000 target): must emit 0 orders!
  const steadyPlan = planCycleExecution({
    session: evaluateFxSession('2026-12-29T13:00:00Z'),
    equity: 100_000,
    positions: new Map([
      ['USD-CAD.MASSIVE_FX', { symbol: 'USD-CAD.MASSIVE_FX', asset_class: 'fx', qty: 8500, qtyText: '8500', marketValue: 8500, unrealizedPnl: 12 }],
    ]),
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState: { windowFills: 14 },
    nowMs: Date.parse('2026-12-29T13:00:00Z'),
  });
  assert.equal(steadyPlan.plannedOrders.length, 0, 'Expected ZERO rebalance ping-pong on built USD-CAD position');
});

test('Exact qty_increment / min_qty formatting for MASSIVE_FX ("1") and KRAKEN ("0.00000001")', () => {
  assert.equal(formatInstrumentQty(7476.89, '1', '1'), '7476');
  assert.equal(formatInstrumentQty(0.95, '1', '1'), null);
  assert.equal(formatInstrumentQty(7476.123456789, '0.00000001', '4'), '7476.12345678');
  assert.equal(formatInstrumentQty(3.99999999, '0.00000001', '4'), null);
  assert.equal(formatInstrumentQty(12.38, '0.05', '10'), '12.35');
});

test('MPPM(gamma=10) v2 risk polytope: <= 10% pair, <= 28% gross (>= 72% cash), <= 18% net USD beta', () => {
  const equity = 100_000;
  const raw = new Map([
    ['EUR-USD.MASSIVE_FX', -20_000],
    ['GBP-USD.MASSIVE_FX', -20_000],
    ['USD-JPY.MASSIVE_FX', 20_000],
  ]);

  const projected = projectTargetsToRiskCaps(raw, equity);
  let gross = 0;
  let netUsd = 0;
  for (const [sym, val] of projected.entries()) {
    assert.ok(Math.abs(val) <= 10_000 + 1e-6, `pair ${sym} exceeded 10% cap: ${val}`);
    gross += Math.abs(val);
    netUsd += computePositionUsdBeta(sym, val);
  }
  assert.ok(gross <= 28_000 + 1e-6, `gross ${gross} exceeded 28% cap`);
  assert.ok(Math.abs(netUsd) <= 18_000 + 1e-6, `net USD beta ${netUsd} exceeded 18% cap`);
});

test('17:00 NY daily split -0.14% hard stop and 3-tier early profit-lock ratchet', () => {
  const state = {};
  let s = evaluateDailySplitRisk(state, '2026-12-29', 100_000);
  assert.equal(s.dayHalted, false);

  // Tier 1 (+0.09% => locks +0.035%)
  s = evaluateDailySplitRisk(state, '2026-12-29', 100_090);
  assert.equal(s.dayLockedFloorReturn, 0.00035);
  assert.equal(s.dayHalted, false);

  // Tier 2 (+0.19% => locks +0.10%)
  s = evaluateDailySplitRisk(state, '2026-12-29', 100_190);
  assert.equal(s.dayLockedFloorReturn, 0.0010);

  // Tier 3 (+0.36% => locks +0.22%)
  s = evaluateDailySplitRisk(state, '2026-12-29', 100_360);
  assert.equal(s.dayLockedFloorReturn, 0.0022);

  // Pull back to +0.21% => triggers profit-lock ratchet halt!
  s = evaluateDailySplitRisk(state, '2026-12-29', 100_210);
  assert.equal(s.dayHalted, true);
  assert.match(s.dayHaltReason, /profit_lock_ratchet_hit/);

  // Next 17:00 NY split ('2026-12-30') resets halt and anchors new dayOpenEquity = 100,210
  s = evaluateDailySplitRisk(state, '2026-12-30', 100_210);
  assert.equal(s.dayHalted, false);
  assert.equal(s.dayOpenEquity, 100_210);

  // -0.15% drawdown triggers -0.14% daily hard stop
  s = evaluateDailySplitRisk(state, '2026-12-30', 100_210 * (1 - 0.0015));
  assert.equal(s.dayHalted, true);
  assert.match(s.dayHaltReason, /daily_hard_stop_hit/);
});

test('G10 factor, 45m anti-whipsaw cooldown, $1,900 slice pacing (<13 fills), and triple-lock bind guard', () => {
  const pairsConfig = [
    ['EUR-USD', 1.06, 0.0007, 0.9],
    ['GBP-USD', 1.27, 0.0006, 1.1],
    ['AUD-USD', 0.65, 0.0001, 1.2],
    ['USD-CAD', 1.43, 0.0002, 1.1],
    ['USD-CHF', 0.86, 0.0006, 1.5],
    ['USD-JPY', 160.0, 0.0008, 1.3],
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
  // Non-major crosses like EUR-JPY are excluded from fresh entryEligible (only 5 liquid majors trade!)
  assert.equal(signalReport.bestSignalByPair.get('EUR-JPY').entryEligible, false);
  assert.equal(signalReport.bestSignalByPair.get('EUR-USD').entryEligible, true);

  // Opposing SHORT position on EUR-USD.MASSIVE_FX (-5000 EUR): closes to 0 first + stamps 45m anti-whipsaw cooldown!
  const nowMs = Date.parse('2026-12-29T13:00:00Z'); // Prime London-NY overlap
  const session = evaluateFxSession(nowMs);
  const botState = { windowFills: 4, flipCooldownUntil: {}, pairCooldownUntil: {} };
  const positions = new Map([
    ['EUR-USD.MASSIVE_FX', { symbol: 'EUR-USD.MASSIVE_FX', asset_class: 'fx', qty: -5000, qtyText: '-5000' }],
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

  const closeOrd = plan1.plannedOrders.find((o) => o.symbol === 'EUR-USD.MASSIVE_FX');
  assert.ok(closeOrd, 'Expected closing order on EUR-USD');
  assert.equal(closeOrd.side, 'buy');
  assert.equal(closeOrd.qty, '5000');
  assert.equal(closeOrd.isReduce, true);
  assert.ok(botState.pairCooldownUntil['EUR-USD'] >= nowMs + 45 * 60_000, 'Expected 45m anti-whipsaw cooldown');

  // While windowFills < 13, new major entries use calibrated ~$1,900 ($1,600-$2,200) pacing slices!
  const openSlices = plan1.plannedOrders.filter((o) => !o.isReduce);
  assert.ok(openSlices.length >= 1 && openSlices.length <= 3);
  for (const ord of openSlices) {
    assert.ok(ord.estimatedUsd >= 1_600 && ord.estimatedUsd <= 2_200, `Expected $1.6k-$2.2k paced slice, got $${ord.estimatedUsd}`);
  }

  // 30 minutes later (still inside 45m cooldown): EUR-USD must remain blocked!
  const plan2 = planCycleExecution({
    session: evaluateFxSession(nowMs + 30 * 60_000),
    equity: 100_000,
    positions: new Map(),
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState,
    nowMs: nowMs + 30 * 60_000,
  });
  assert.equal(
    plan2.plannedOrders.find((o) => o.symbol === 'EUR-USD.MASSIVE_FX'),
    undefined,
    '45m anti-whipsaw cooldown must block re-entry at +30m',
  );

  // Triple-lock bind order guard tests
  assert.equal(canTouchOpenOrder({ client_order_id: 'mf1:lk342npsfkxsfeghq5jwomxnhgw4phlzvtvltok4', asset_class: 'crypto', symbol: 'BTC-USD' }), false);
  assert.throws(() => assertSafeFxRaceOrder({
    client_order_id: 'mf1:lk342npsfkxsfeghq5jwomxnhgw4phlzvtvltok4',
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
    qty: '1800',
  }), true);

  const steadyMppm = computeMppmScore([0.0025, 0.0024, 0.0026, 0.0022, 0.0025], 10, 260);
  const boomBustMppm = computeMppmScore([0.018, -0.025, 0.015, -0.018, 0.022], 10, 260);
  assert.ok(steadyMppm > 0.55);
  assert.ok(steadyMppm > boomBustMppm);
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

  // 1. Thursday Dec 31 16:25 NY (before 16:40 NY blackout): $20,000 open position flattens 100% in <= $8,000 slices!
  const thuFlattenSession = evaluateFxSession('2026-12-31T21:25:00Z');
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
    nowMs: Date.parse('2026-12-31T21:25:00Z'),
  });
  assert.equal(thuPlan.plannedOrders.length, 3, 'Expected 3 slices ($8k + $8k + $4k) to flatten $20k cleanly');
  const totalClosedQty = thuPlan.plannedOrders.reduce((acc, o) => acc + Number(o.qty), 0);
  assert.equal(totalClosedQty, 20_000);
  for (const ord of thuPlan.plannedOrders) {
    assert.equal(ord.side, 'sell');
    assert.ok(ord.estimatedUsd <= 8_000 + 1e-6);
  }

  // 2. Wednesday Dec 30 16:25 NY 3x swap guard: negative-carry SHORT USD-JPY (-6000) is flattened before 16:40 NY
  const wedSession = evaluateFxSession('2026-12-30T21:25:00Z');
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
    nowMs: Date.parse('2026-12-30T21:25:00Z'),
  });
  assert.equal(wedPlan.plannedOrders.length, 1);
  assert.equal(wedPlan.plannedOrders[0].side, 'buy');
  assert.equal(wedPlan.plannedOrders[0].qty, '6000');

  // 3. Dead Asian off-prime hours (04:15Z): flattens flat/losing position (< +0.08%) and opens ZERO new entries!
  const asianPlan = planCycleExecution({
    session: evaluateFxSession('2026-12-29T04:15:00Z'),
    equity: 100_000,
    positions: new Map([
      ['EUR-USD.MASSIVE_FX', { symbol: 'EUR-USD.MASSIVE_FX', asset_class: 'fx', qty: 4000, qtyText: '4000', marketValue: 4280, unrealizedPnl: -1.5 }],
    ]),
    instrumentsMap,
    marketSnapshot,
    signalReport,
    botState: { windowFills: 6 },
    nowMs: Date.parse('2026-12-29T04:15:00Z'),
  });
  assert.equal(asianPlan.plannedOrders.length, 1);
  assert.equal(asianPlan.plannedOrders[0].isReduce, true);
  assert.equal(asianPlan.plannedOrders[0].reason, 'off_prime_asian_flatten');

  // 4. Close-only / delisted instrument may only be reduced/closed, never opened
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

  // 5. Prime-session pace helper triggers calibrated $1,750 ($1.6k-$2.2k) major slice when behind pace (<13 fills)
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
  assert.ok(pacePlan.plannedOrders[0].estimatedUsd >= 1_600 && pacePlan.plannedOrders[0].estimatedUsd <= 2_200);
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

    // Verify deterministic bind nonce matches live v2 agent in PREDICTED.json
    const parsed = validatePredictedBindBytes(orig, '01a26057-3570-7341-bba7-db4fc684b2f8');
    assert.equal(parsed.handle, 'meridian-london-ny-fx');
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
