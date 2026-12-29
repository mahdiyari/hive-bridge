export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Something which is tried again and again */
export interface Rest {
  /** Not before this. By performance.now(), because the clock can jump */
  restsUntil: number
  /** The last rest, the next one is longer */
  delay: number
}

/** From 10 seconds to 10 minutes, so many old items don't hold up the new ones */
export const restLonger = (item: Rest) => {
  item.delay = Math.min(Math.max(item.delay * 2, 10_000), 600_000)
  item.restsUntil = performance.now() + item.delay
}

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
