/** Calendar dates and times are always in the viewing person's locale and timezone. */
export function messageTime(at: number | undefined, now = new Date()) {
  if (at === undefined || !Number.isFinite(at)) return undefined
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return undefined
  const day = (value: Date): string => `${value.getFullYear()}-${value.getMonth()}-${value.getDate()}`
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  const key = day(date)
  const label = key === day(now) ? 'Today' : key === day(yesterday) ? 'Yesterday'
    : new Intl.DateTimeFormat(undefined, {
      weekday: 'short', month: 'short', day: 'numeric',
      ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const })
    }).format(date)
  return {
    day: key,
    label,
    time: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date),
    full: new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' }).format(date),
    iso: date.toISOString()
  }
}
