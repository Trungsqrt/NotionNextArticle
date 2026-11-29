/**
 * lib/study/timezone.ts — IANA timezone validation & local calendar-day bucketing
 * ───────────────────────────────────────────────────────────────────────────────
 * Uses the built-in `Intl.DateTimeFormat` API (zero external dependencies) to:
 * - Detect the browser's IANA timezone safely.
 * - Validate client-supplied timezone strings on the server with safe UTC fallback.
 * - Bucket future FSRS due timestamps into mutually exclusive local calendar-day
 *   categories (`laterToday`, `tomorrow`, `next3Days`, `next7Days`, `later`) while
 *   respecting local midnights and Daylight Saving Time (23h / 25h days).
 *
 * All persisted FSRS timestamps remain UTC ISO-8601 strings; timezone is used
 * exclusively for display bucketing of Upcoming Reviews.
 */

const MAX_TIMEZONE_LENGTH = 100
const SAFE_TIMEZONE_PATTERN = /^[A-Za-z0-9_/+.-]+$/
const MS_PER_UTC_DAY = 86_400_000

export type UpcomingReviewBucket =
  | 'laterToday'
  | 'tomorrow'
  | 'next3Days'
  | 'next7Days'
  | 'later'

export type RecallDueClassification = 'due' | UpcomingReviewBucket

/**
 * Validates an IANA timezone string using `Intl.DateTimeFormat`.
 * Returns the validated trimmed timezone string, or `'UTC'` if missing or invalid.
 */
export function normalizeIanaTimeZone(raw?: string | null): string {
  if (typeof raw !== 'string') return 'UTC'
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TIMEZONE_LENGTH ||
    !SAFE_TIMEZONE_PATTERN.test(trimmed)
  ) {
    return 'UTC'
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    return trimmed
  } catch {
    return 'UTC'
  }
}

/**
 * Detects the current runtime's IANA timezone via `Intl.DateTimeFormat`,
 * falling back safely to `'UTC'` if unavailable or unrecognized.
 */
export function getBrowserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return normalizeIanaTimeZone(tz)
  } catch {
    return 'UTC'
  }
}

function getLocalCivilDayNumber(
  formatter: Intl.DateTimeFormat,
  timestampMs: number
): number {
  const parts = formatter.formatToParts(new Date(timestampMs))
  let year = 0
  let month = 0
  let day = 0
  for (const part of parts) {
    if (part.type === 'year') year = Number.parseInt(part.value, 10)
    else if (part.type === 'month') month = Number.parseInt(part.value, 10)
    else if (part.type === 'day') day = Number.parseInt(part.value, 10)
  }
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_UTC_DAY)
}

/**
 * Creates a reusable classifier anchored at `nowMs` in the validated `timeZone`.
 *
 * Buckets are mutually exclusive based on local calendar-day difference
 * (`dueLocalDay - todayLocalDay`) for cards strictly in the future (`dueMs > nowMs`):
 * - `dueMs <= nowMs`: `'due'`
 * - `dayDiff <= 0`:   `'laterToday'` (still the same local calendar day)
 * - `dayDiff === 1`:  `'tomorrow'`
 * - `dayDiff 2..3`:   `'next3Days'`
 * - `dayDiff 4..7`:   `'next7Days'`
 * - `dayDiff >= 8`:   `'later'`
 */
export function createUpcomingReviewBucketClassifier(
  nowMs: number,
  rawTimeZone?: string | null
): {
  timeZone: string
  classify: (dueMs: number) => RecallDueClassification
} {
  const timeZone = normalizeIanaTimeZone(rawTimeZone)
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const todayDayNumber = getLocalCivilDayNumber(formatter, nowMs)

  return {
    timeZone,
    classify(dueMs: number): RecallDueClassification {
      if (dueMs <= nowMs) return 'due'
      const dueDayNumber = getLocalCivilDayNumber(formatter, dueMs)
      const dayDiff = dueDayNumber - todayDayNumber
      if (dayDiff <= 0) return 'laterToday'
      if (dayDiff === 1) return 'tomorrow'
      if (dayDiff <= 3) return 'next3Days'
      if (dayDiff <= 7) return 'next7Days'
      return 'later'
    },
  }
}

export function classifyUpcomingReviewBucket(
  nowMs: number,
  dueMs: number,
  rawTimeZone?: string | null
): RecallDueClassification {
  return createUpcomingReviewBucketClassifier(nowMs, rawTimeZone).classify(dueMs)
}
