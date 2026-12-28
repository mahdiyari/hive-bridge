export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

const UNITS = [
  ['day', 86_400],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
] as const
const relativeTime = new Intl.RelativeTimeFormat('en')

/** For users, e.g. "in 3 days" or "expired" */
export const timeUntil = (time: number) => {
  const seconds = (time - Date.now()) / 1000
  const unit = UNITS.find(([, size]) => seconds >= size)
  return unit
    ? relativeTime.format(Math.round(seconds / unit[1]), unit[0])
    : 'expired'
}
