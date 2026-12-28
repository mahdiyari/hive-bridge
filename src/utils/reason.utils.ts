/** Everyone can read it, and our errors name the nodes only after the first sentence */
export const toReason = (e: unknown) =>
  // A Hive node can write a part of it
  (e as Error).message.split('. ')[0].slice(0, 500)

/** For the log. Some errors have a number which is another one in every round */
export const isNewReason = (reason: string, before: string) =>
  reason.replace(/\d/g, '') !== before.replace(/\d/g, '')
