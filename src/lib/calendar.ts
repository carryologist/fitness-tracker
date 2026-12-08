// This personal tracker uses Los Angeles days for timestamped workouts.
// BodyMeasurement dates are calendar labels stored at UTC midnight, not instants.
export const TRACKER_TIME_ZONE = 'America/Los_Angeles'
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TRACKER_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
})
export function workoutDay(date: Date): string {
  const parts = formatter.formatToParts(date)
  const value = (type: string) => parts.find(p => p.type === type)!.value
  return `${value('year')}-${value('month')}-${value('day')}`
}
export function civilDate(key: string): Date {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year, month - 1, day, 12)
}
export function workoutCalendarDate(date: Date): Date { return civilDate(workoutDay(date)) }
export function measurementCalendarDate(date: Date): Date { return civilDate(date.toISOString().slice(0, 10)) }
export function dayNumber(key: string): number { return Date.parse(`${key}T00:00:00Z`) / 86_400_000 }
export function periodKeys(year: number, quarter?: number) {
  const month = quarter ? (quarter - 1) * 3 : 0
  const key = (y: number, m: number) => `${y}-${String(m + 1).padStart(2, '0')}-01`
  const next = month + (quarter ? 3 : 12)
  return { start: key(year, month), end: key(year + Math.floor(next / 12), next % 12) }
}
/** Convert a tracker calendar midnight to an instant, including DST offsets. */
export function trackerMidnight(key: string): Date {
  const target = Date.parse(`${key}T00:00:00Z`)
  let instant = target
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone: TRACKER_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  for (let i = 0; i < 3; i++) {
    const parts = clock.formatToParts(new Date(instant))
    const get = (type: string) => Number(parts.find(p => p.type === type)!.value)
    const displayed = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
    instant += target - displayed
  }
  return new Date(instant)
}
export function yearRange(year: number) {
  const keys = periodKeys(year)
  return { gte: trackerMidnight(keys.start), lt: trackerMidnight(keys.end) }
}

/** Add display-only calendar fields without changing the stored instant. */
export function withWorkoutDate<T extends { date: Date }>(row: T) {
  return { ...row, workoutDate: workoutDay(row.date), timeZone: TRACKER_TIME_ZONE }
}

/** Intersect tracker calendar filters; endDate includes its entire Pacific day. */
export function workoutDateRange({ year, quarter, startDate, endDate, since }: {
  year?: number; quarter?: number; startDate?: string; endDate?: string; since?: string
}): { gte?: Date; lt?: Date } | undefined {
  if (year !== undefined && (!Number.isInteger(year) || year < 2020 || year > 2100)) {
    throw new Error('year must be an integer between 2020 and 2100')
  }
  if (quarter !== undefined && (!Number.isInteger(quarter) || quarter < 1 || quarter > 4 || year === undefined)) {
    throw new Error('quarter must be 1–4 and requires year')
  }
  const range: { gte?: Date; lt?: Date } = {}
  if (year !== undefined) {
    const keys = periodKeys(year, quarter)
    range.gte = trackerMidnight(keys.start)
    range.lt = trackerMidnight(keys.end)
  }
  const calendarKey = (value: string) => {
    const date = new Date(`${value}T00:00:00Z`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      throw new Error('startDate and endDate must be valid YYYY-MM-DD calendar dates')
    }
    return date
  }
  if (startDate !== undefined) {
    calendarKey(startDate)
    const start = trackerMidnight(startDate)
    if (!range.gte || start > range.gte) range.gte = start
  }
  if (endDate !== undefined) {
    const nextDay = calendarKey(endDate)
    nextDay.setUTCDate(nextDay.getUTCDate() + 1)
    const end = trackerMidnight(nextDay.toISOString().slice(0, 10))
    if (!range.lt || end < range.lt) range.lt = end
  }
  if (since !== undefined) {
    const start = new Date(since)
    if (!Number.isFinite(start.getTime())) throw new Error('since must be a valid ISO-8601 timestamp')
    if (!range.gte || start > range.gte) range.gte = start
  }
  if (range.gte && range.lt && range.gte >= range.lt) throw new Error('Date filters must overlap and startDate must not be after endDate')
  return range.gte || range.lt ? range : undefined
}
