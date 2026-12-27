/**
 * Meridian G10 Macro — Exact 17:00 America/New_York Forex Trading-Day Clock & Blackout Guard.
 *
 * Enforces:
 *   1. Five official FX trading-day splits ending at 17:00 America/New_York:
 *      2026-12-28, 2026-12-29, 2026-12-30, 2026-12-31, and 2027-01-04.
 *   2. Zero-order blackouts during:
 *      (a) Pre-open before Sunday Dec 27, 2026 17:16 America/New_York (22:16 UTC)
 *      (b) Daily rollover pause 16:52 – 17:17 America/New_York
 *      (c) New Year's + weekend closure Thursday Dec 31 16:48 NY through Sunday Jan 3 17:17 NY
 *      (d) Final race close from Monday Jan 4 16:48 NY
 *   3. Proactive risk flattening before:
 *      - Thursday Dec 31 16:45 NY (full holiday flatten starting 16:30 NY — zero 3-day gap risk)
 *      - Wednesday Dec 30 16:45 NY (3x Wednesday tom-next swap flatten for negative-carry / low-conviction)
 *      - Monday Jan 4 16:48 NY (clean pre-deadline flatten starting 16:32 NY)
 */

export const FX_TIMEZONE = 'America/New_York';

export const RACE_FX_SPLITS = Object.freeze([
  '2026-12-28',
  '2026-12-29',
  '2026-12-30',
  '2026-12-31',
  '2027-01-04',
]);

const nyFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: FX_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** Extracts exact America/New_York wall-clock components independent of host OS timezone. */
export function getNewYorkParts(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp passed to getNewYorkParts: ${String(input)}`);
  }
  const map = {};
  for (const part of nyFormatter.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);
  const minuteOfDay = hour * 60 + minute;
  const calendarDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  return {
    epochMs: date.getTime(),
    year,
    month,
    day,
    weekday: map.weekday, // 'Sun' | 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat'
    hour,
    minute,
    second,
    minuteOfDay,
    calendarDate,
    wallTime: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`,
  };
}

function addCalendarDays(year, month, day, deltaDays) {
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Returns the 17:00 America/New_York FX trading-day split label (`YYYY-MM-DD`).
 * At or after 17:00:00 NY on calendar day D, the active FX split belongs to D + 1.
 */
export function getFxTradingDayKey(input = Date.now()) {
  const ny = typeof input === 'object' && input !== null && 'calendarDate' in input
    ? input
    : getNewYorkParts(input);
  if (ny.hour >= 17) {
    return addCalendarDays(ny.year, ny.month, ny.day, 1);
  }
  return ny.calendarDate;
}

/** Numeric NY wall-clock comparison key `YYYYMMDDHHMMSS`. */
function nyStamp(ny) {
  return (
    ny.year * 10_000_000_000 +
    ny.month * 100_000_000 +
    ny.day * 1_000_000 +
    ny.hour * 10_000 +
    ny.minute * 100 +
    ny.second
  );
}

/**
 * Evaluates full session status, blackout guards, and pre-rollover flatten directives.
 *
 * When `canSendOrders === false`, the bot MUST send ZERO orders to predicted.gg.
 */
export function evaluateFxSession(input = Date.now()) {
  const ny = getNewYorkParts(input);
  const stamp = nyStamp(ny);
  const fxDayKey = getFxTradingDayKey(ny);
  const splitIndex = RACE_FX_SPLITS.indexOf(fxDayKey) + 1; // 1..5 when in official splits, 0 otherwise

  // Minutes elapsed since 17:00 NY open of the current FX trading day (0..1439)
  const minutesIntoFxDay = ny.hour >= 17
    ? (ny.hour - 17) * 60 + ny.minute
    : (7 + ny.hour) * 60 + ny.minute;

  const base = {
    ny,
    fxDayKey,
    splitIndex,
    minutesIntoFxDay,
    hoursIntoFxDay: minutesIntoFxDay / 60,
    canSendOrders: true,
    allowNewEntries: true,
    flattenAll: false,
    flattenTripleSwap: false,
    isThursdayUsdcadTripleSwap: ny.weekday === 'Thu' && ny.minuteOfDay >= 16 * 60 + 25 && ny.minuteOfDay < 16 * 60 + 52,
    phase: 'ACTIVE_TRADING',
    reason: 'regular_fx_session',
  };

  // (a) Pre-open blackout: strictly before Sunday Dec 27, 2026 17:16:00 America/New_York
  if (stamp < 2026_12_27_17_16_00) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      phase: 'BLACKOUT_PRE_OPEN',
      reason: 'pre_open_before_sun_dec27_1716_ny',
    };
  }

  // (d) Final race close blackout: from Monday Jan 4, 2027 16:48:00 America/New_York
  if (stamp >= 2027_01_04_16_48_00) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      phase: 'BLACKOUT_FINAL_CLOSE',
      reason: 'final_close_from_mon_jan04_1648_ny',
    };
  }

  // (c) New Year's + weekend closure: Thursday Dec 31 16:48:00 NY through Sunday Jan 3 17:17:59 NY
  if (stamp >= 2026_12_31_16_48_00 && stamp <= 2027_01_03_17_17_59) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      phase: 'BLACKOUT_HOLIDAY_WEEKEND',
      reason: 'new_years_and_weekend_closure_dec31_1648_to_jan03_1717_ny',
    };
  }

  // Generic FX weekend guard (any Friday >= 16:52 NY, all Saturday, or Sunday <= 17:17 NY)
  if (
    (ny.weekday === 'Fri' && ny.minuteOfDay >= 16 * 60 + 52) ||
    ny.weekday === 'Sat' ||
    (ny.weekday === 'Sun' && ny.minuteOfDay <= 17 * 60 + 17)
  ) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      phase: 'BLACKOUT_WEEKEND',
      reason: 'fx_weekend_closed',
    };
  }

  // (b) Daily rollover blackout: 16:52:00 – 17:17:59 America/New_York (opens cleanly at 17:18:00 NY)
  if (ny.minuteOfDay >= 16 * 60 + 52 && ny.minuteOfDay <= 17 * 60 + 17) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      phase: 'BLACKOUT_DAILY_ROLLOVER',
      reason: 'daily_rollover_blackout_1652_to_1717_ny',
    };
  }

  // Pre-holiday mandatory flatten window: Thu Dec 31 16:28:00 – 16:47:59 NY (flattens all positions before 16:45 NY)
  if (ny.calendarDate === '2026-12-31' && ny.minuteOfDay >= 16 * 60 + 28 && ny.minuteOfDay < 16 * 60 + 48) {
    return {
      ...base,
      canSendOrders: true,
      allowNewEntries: false,
      flattenAll: true,
      phase: 'PRE_HOLIDAY_FLATTEN',
      reason: 'flatten_all_before_thu_dec31_1645_ny_holiday_gap',
    };
  }

  // Final day pre-deadline clean flatten window: Mon Jan 4 16:30:00 – 16:47:59 NY
  if (ny.calendarDate === '2027-01-04' && ny.minuteOfDay >= 16 * 60 + 30 && ny.minuteOfDay < 16 * 60 + 48) {
    return {
      ...base,
      canSendOrders: true,
      allowNewEntries: false,
      flattenAll: true,
      phase: 'PRE_FINAL_CLOSE_FLATTEN',
      reason: 'flatten_all_before_mon_jan04_1648_ny_deadline',
    };
  }

  // Wednesday Dec 30 3x tom-next swap guard: 16:25:00 – 16:51:59 NY (flattens negative-carry & low-conviction before 16:45 NY)
  if (ny.calendarDate === '2026-12-30' && ny.minuteOfDay >= 16 * 60 + 25 && ny.minuteOfDay < 16 * 60 + 52) {
    return {
      ...base,
      canSendOrders: true,
      allowNewEntries: false,
      flattenTripleSwap: true,
      phase: 'PRE_WEDNESDAY_3X_SWAP_GUARD',
      reason: 'flatten_low_conviction_or_negative_carry_before_wed_dec30_1645_ny',
    };
  }

  // Regular daily pre-rollover entry freeze (16:42 – 16:51:59 NY): allow reduces/stops only, no fresh entries right before 16:52 blackout
  if (ny.minuteOfDay >= 16 * 60 + 42 && ny.minuteOfDay < 16 * 60 + 52) {
    return {
      ...base,
      canSendOrders: true,
      allowNewEntries: false,
      phase: 'PRE_ROLLOVER_FREEZE',
      reason: 'freeze_new_entries_10m_before_daily_rollover',
    };
  }

  return base;
}

/** Concise human-readable status note for operator logs during active & blackout phases. */
export function describeSessionTransition(session) {
  if (!session) return 'unknown_session';
  if (session.phase === 'BLACKOUT_PRE_OPEN') {
    return 'waiting for Sun Dec 27 17:18 America/New_York race open';
  }
  if (session.phase === 'BLACKOUT_DAILY_ROLLOVER') {
    return 'daily 16:52-17:17 NY rollover pause (resumes 17:18 NY)';
  }
  if (session.phase === 'BLACKOUT_HOLIDAY_WEEKEND') {
    return 'New Year holiday + weekend closure (resumes Sun Jan 3 17:18 NY)';
  }
  if (session.phase === 'BLACKOUT_FINAL_CLOSE') {
    return 'race window closed (Mon Jan 4 16:48 NY lock)';
  }
  return `active FX split ${session.fxDayKey} (#${session.splitIndex}/5)`;
}
