import { logger } from '@/utils/logger'
import { toReason } from '@/utils/reason.utils'
import { restLonger } from '@/utils/time.utils'
import { Wrap } from './Wrap'
import { pendingWraps } from './Wraps'

/**
 * Sends the mints of both tokens with the gas key, one after the other because they share its
 * nonces. In its own loop, so nothing else waits for a slow transaction
 */
class Mints {
  private readonly INTERVAL = 500
  /** Every deposit can have the same problem, and a try is several requests */
  private readonly ERROR_INTERVAL = 5_000
  /**
   * Nobody knows which nodes have a gas key or are online. So every node waits a random time
   * for each deposit, and with hundreds of them everyone has another order
   */
  private readonly MAX_WAIT = 30_000
  /** Normally it is final then. If the block was replaced by another one, we mint again */
  private readonly MINTED_REST = 40 * 60_000
  /** The reasons in the log since the last mint. One line for each is enough */
  private readonly warned: Set<string> = new Set()

  /** Only with a gas key */
  start() {
    this.processNext()
  }

  private async processNext() {
    const wrap = this.findNext()
    const isFine = !wrap || (await this.process(wrap))
    const interval = isFine ? this.INTERVAL : this.ERROR_INTERVAL
    setTimeout(() => this.processNext(), interval)
  }

  /** The one whose time was first */
  private findNext() {
    let next: Wrap | undefined
    const now = performance.now()
    let restsUntil = now
    for (const wrap of pendingWraps.wraps.values()) {
      const { chain, signatures } = wrap
      if (chain.paused || signatures.size < chain.multisigThreshold) {
        continue
      }
      wrap.mint ??= {
        restsUntil: now + Math.random() * this.MAX_WAIT,
        delay: 0,
      }
      if (wrap.mint.restsUntil <= restsUntil) {
        next = wrap
        restsUntil = wrap.mint.restsUntil
      }
    }
    return next
  }

  /** Returns false after an error - never rejects */
  private async process(wrap: Wrap) {
    const { chain, data, signatures, deposit } = wrap
    const { trxId, opInTrx, address } = data
    const mint = wrap.mint!
    try {
      signatures.prune(await chain.getSigners())
      const { multisigThreshold } = chain
      if (signatures.size < multisigThreshold) {
        return true
      }
      if (!(await chain.hasMinted(trxId, opInTrx, 'latest'))) {
        // The others would only cost more gas
        await chain.mint(data, signatures.list.slice(0, multisigThreshold))
        this.warned.clear()
        logger.info(
          `Minted deposit ${trxId}:${opInTrx} of ${deposit.amount} to ${address}`
        )
      }
      mint.restsUntil = performance.now() + this.MINTED_REST
      return true
    } catch (e) {
      // Without the numbers, for example how much ETH is missing
      const reason = toReason(e).replace(/\d/g, '')
      if (!this.warned.has(reason)) {
        this.warned.add(reason)
        logger.warning(
          `Deposit ${trxId}:${opInTrx} is not minted yet (will retry): ${
            (e as Error).message
          }`
        )
      }
      restLonger(mint)
      return false
    }
  }
}

export const mints = new Mints()
