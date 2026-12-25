import { logger } from '@/utils/logger'

const MIN_DELAY = 10_000
const MAX_DELAY = 600_000

/**
 * Run the handler of one item read from a chain - never rejects.
 * A failed item is retried later with a growing delay, so it can't stop the node,
 * get lost, or hold back the items after it.
 * @param label Used in logs to identify the item
 */
export const runWithRetry = async (
  label: string,
  handler: () => unknown,
  attempt = 0
): Promise<void> => {
  try {
    await handler()
  } catch (e) {
    const delay = Math.min(MIN_DELAY * 2 ** attempt, MAX_DELAY)
    logger.warning(`${label} failed (retry in ${delay / 1000}s):`, e)
    setTimeout(() => runWithRetry(label, handler, attempt + 1), delay)
  }
}
