/**
 * Meridian London-NY FX (v3.0) — Exact 17:00 America/New_York Split Clock,
 * Expanded 06:00Z–21:00Z Active London + NY Window, and 16:40–17:20 NY Rollover Shield.
 */

export const FX_TIMEZONE = 'America/New_York';
export const PRIME_SESSION_START_UTC_MIN = 6 * 60;       // 06:00 UTC (Frankfurt/London early momentum)
export const PRIME_SESSION_END_UTC_MIN = 21 * 60;        // 21:00 UTC (full London + NY active window)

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
  const dateObj = input instanceof Date ? input : new Date(input);
  const ny = getNewYorkParts(dateObj);
  const stamp = nyStamp(ny);
  const fxDayKey = getFxTradingDayKey(ny);
  const splitIndex = RACE_FX_SPLITS.indexOf(fxDayKey) + 1; // 1..5 when in official splits, 0 otherwise

  const utcHour = dateObj.getUTCHours();
  const utcMinute = dateObj.getUTCMinutes();
  const utcMinuteOfDay = utcHour * 60 + utcMinute;
  const isPrimeSession =
    utcMinuteOfDay >= PRIME_SESSION_START_UTC_MIN &&
    utcMinuteOfDay < PRIME_SESSION_END_UTC_MIN;

  // Minutes elapsed since 17:00 NY open of the current FX trading day (0..1439)
  const minutesIntoFxDay = ny.hour >= 17
    ? (ny.hour - 17) * 60 + ny.minute
    : (7 + ny.hour) * 60 + ny.minute;

  const base = {
    ny,
    utcHour,
    utcMinute,
    utcMinuteOfDay,
    isPrimeSession,
    fxDayKey,
    splitIndex,
    minutesIntoFxDay,
    hoursIntoFxDay: minutesIntoFxDay / 60,
    canSendOrders: true,
    allowNewEntries: isPrimeSession,
    offPrimeManageOnly: !isPrimeSession,
    flattenAll: false,
    flattenTripleSwap: false,
    isThursdayUsdcadTripleSwap: ny.weekday === 'Thu' && ny.minuteOfDay >= 16 * 60 + 15 && ny.minuteOfDay < 16 * 60 + 40,
    phase: isPrimeSession ? 'ACTIVE_PRIME_LONDON_NY' : 'OFF_PRIME_ASIAN_GUARD',
    reason: isPrimeSession ? 'prime_london_ny_session_0600z_2100z' : 'off_prime_runner_hold_only_outside_0600z_2100z',
  };

  // (a) Pre-open blackout: strictly before Sunday Dec 27, 2026 17:21:00 America/New_York
  if (stamp < 2026_12_27_17_21_00) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      phase: 'BLACKOUT_PRE_OPEN',
      reason: 'pre_open_before_sun_dec27_1721_ny',
    };
  }

  // (d) Final race close blackout: from Monday Jan 4, 2027 16:40:00 America/New_York
  if (stamp >= 2027_01_04_16_40_00) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      phase: 'BLACKOUT_FINAL_CLOSE',
      reason: 'final_close_from_mon_jan04_1640_ny',
    };
  }

  // (c) New Year's + weekend closure: Thursday Dec 31 16:40:00 NY through Sunday Jan 3 17:20:59 NY
  if (stamp >= 2026_12_31_16_40_00 && stamp <= 2027_01_03_17_20_59) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      phase: 'BLACKOUT_HOLIDAY_WEEKEND',
      reason: 'new_years_and_weekend_closure_dec31_1640_to_jan03_1720_ny',
    };
  }

  // Generic FX weekend guard (any Friday >= 16:40 NY, all Saturday, or Sunday <= 17:20 NY)
  if (
    (ny.weekday === 'Fri' && ny.minuteOfDay >= 16 * 60 + 40) ||
    ny.weekday === 'Sat' ||
    (ny.weekday === 'Sun' && ny.minuteOfDay <= 17 * 60 + 20)
  ) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      phase: 'BLACKOUT_WEEKEND',
      reason: 'fx_weekend_closed',
    };
  }

  // (b) Daily rollover shield: 16:40:00 – 17:20:59 America/New_York (ZERO orders during 16:40–17:20 NY!)
  if (ny.minuteOfDay >= 16 * 60 + 40 && ny.minuteOfDay <= 17 * 60 + 20) {
    return {
      ...base,
      canSendOrders: false,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      phase: 'BLACKOUT_DAILY_ROLLOVER',
      reason: 'daily_rollover_shield_1640_to_1720_ny',
    };
  }

  // Pre-holiday mandatory flatten window: Thu Dec 31 16:15:00 – 16:39:59 NY (flattens all positions before 16:40 NY)
  if (ny.calendarDate === '2026-12-31' && ny.minuteOfDay >= 16 * 60 + 15 && ny.minuteOfDay < 16 * 60 + 40) {
    return {
      ...base,
      canSendOrders: true,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      flattenAll: true,
      phase: 'PRE_HOLIDAY_FLATTEN',
      reason: 'flatten_all_before_thu_dec31_1640_ny_holiday_gap',
    };
  }

  // Final day pre-deadline clean flatten window: Mon Jan 4 16:15:00 – 16:39:59 NY
  if (ny.calendarDate === '2027-01-04' && ny.minuteOfDay >= 16 * 60 + 15 && ny.minuteOfDay < 16 * 60 + 40) {
    return {
      ...base,
      canSendOrders: true,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      flattenAll: true,
      phase: 'PRE_FINAL_CLOSE_FLATTEN',
      reason: 'flatten_all_before_mon_jan04_1640_ny_deadline',
    };
  }

  // Wednesday Dec 30 3x tom-next swap guard: 16:15:00 – 16:39:59 NY (flattens negative-carry & low-conviction before 16:40 NY)
  if (ny.calendarDate === '2026-12-30' && ny.minuteOfDay >= 16 * 60 + 15 && ny.minuteOfDay < 16 * 60 + 40) {
    return {
      ...base,
      canSendOrders: true,
      allowNewEntries: false,
      offPrimeManageOnly: false,
      flattenTripleSwap: true,
      phase: 'PRE_WEDNESDAY_3X_SWAP_GUARD',
      reason: 'flatten_low_conviction_or_negative_carry_before_wed_dec30_1640_ny',
    };
  }

  return base;
}

/** Concise human-readable status note for operator logs during active & blackout phases. */
export function describeSessionTransition(session) {
  if (!session) return 'unknown_session';
  if (session.phase === 'BLACKOUT_PRE_OPEN') {
    return 'waiting for Sun Dec 27 17:21 America/New_York race open';
  }
  if (session.phase === 'BLACKOUT_DAILY_ROLLOVER') {
    return 'daily 16:40-17:20 NY rollover shield (resumes 17:21 NY)';
  }
  if (session.phase === 'BLACKOUT_HOLIDAY_WEEKEND') {
    return 'New Year holiday + weekend closure (resumes Sun Jan 3 17:21 NY)';
  }
  if (session.phase === 'BLACKOUT_FINAL_CLOSE') {
    return 'race window closed (Mon Jan 4 16:40 NY lock)';
  }
  if (session.phase === 'OFF_PRIME_ASIAN_GUARD') {
    return 'off-prime runner guard (0 new entries outside 06:00Z-21:00Z London/NY; profitable ER>=0.42 runners held)';
  }
  return `prime London/NY FX split ${session.fxDayKey} (#${session.splitIndex}/5)`;
}
