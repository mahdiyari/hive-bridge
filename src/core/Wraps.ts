import { restLonger, sleep } from '@/utils/time.utils'
import { config } from '@/core/config'
import { messageList } from '@/network/messageList'
import { logger } from '@/utils/logger'
import { isNewReason, toReason } from '@/utils/reason.utils'
import { Wrap } from './Wrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

class Wraps {
  /** Short, because the user waits for the signatures */
  private readonly INTERVAL = 2_000
  /** By msgHash */
  readonly wraps: Map<string, Wrap> = new Map()
  /** Why the last one failed. All of them fail if the RPC nodes do, and one line is enough */
  private problem = ''

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async processAll() {
    let wrap
    while ((wrap = this.findNext())) {
      await this.process(wrap)
      // Signing is slow, and peers drop more than 100 messages per second
      await sleep(50)
    }
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  /**
   * New ones have no rest yet and come first, the newest before the others. After a start
   * hundreds can wait. The next is the one whose rest is over for the longest time
   */
  private findNext() {
    let next: Wrap | undefined
    let restsUntil = performance.now()
    for (const wrap of this.wraps.values()) {
      if (wrap.restsUntil <= restsUntil) {
        next = wrap
        restsUntil = wrap.restsUntil
      }
    }
    return next
  }

  /** Do the next step and rest after it - never rejects */
  private async process(wrap: Wrap) {
    try {
      await this.advance(wrap)
    } catch (e) {
      const reason = toReason(e)
      if (isNewReason(reason, this.problem)) {
        const { trxId, opInTrx } = wrap.data
        logger.warning(`Deposit ${trxId}:${opInTrx} failed (will retry):`, e)
      }
      this.problem = reason
    }
    restLonger(wrap)
  }

  private async advance(wrap: Wrap) {
    const { msgHash, chain, data, signatures } = wrap
    if (wrap.canBeFinal() && (await this.isOver(wrap))) {
      this.wraps.delete(msgHash)
      return
    }
    const signers = await chain.getSigners()
    // The contract rejects signatures of removed signers
    signatures.prune(signers)
    // We can become a signer after the deposit
    if (
      ACTIVE_KEY &&
      signers.some(([username]) => username === USERNAME) &&
      !signatures.has(USERNAME!)
    ) {
      await this.sign(wrap, USERNAME!)
    }
    if (signatures.size < chain.multisigThreshold) {
      messageList.REQUEST_WRAP_SIGNATURES(msgHash)
    }
  }

  /** The mint is final, or its time is over */
  private async isOver(wrap: Wrap) {
    const { chain, data } = wrap
    const { trxId, opInTrx } = data
    // Hundreds can wait, and public nodes allow only some requests per second
    await sleep(250)
    const isMinted = await chain.hasMinted(trxId, opInTrx, 'finalized')
    this.problem = ''
    if (isMinted) {
      return true
    }
    if (!wrap.isExpired()) {
      return false
    }
    const amount = `${(data.amount / 1000).toFixed(3)} ${data.symbol}`
    const end = new Date(data.deadline * 1000).toISOString()
    logger.warning(
      `Deposit ${trxId}:${opInTrx} of ${amount} from ${data.username} to ${data.address} ends at ${end}, and we saw no mint yet. Before you pay it back, check hasMinted after the end, see the README`
    )
    return true
  }

  private async sign(wrap: Wrap, operator: string) {
    const signature = await wrap.chain.signMsgHash(wrap.msgHash)
    if ((await wrap.addSignature(operator, signature)) === 'added') {
      messageList.WRAP_SIGNATURES(wrap.msgHash, wrap.signatures.only(operator))
    }
  }

  /** Every deposit stays here until its mint is final or its time is over */
  public addWrap(wrap: Wrap) {
    this.wraps.set(wrap.msgHash, wrap)
  }
}

export const pendingWraps = new Wraps()
