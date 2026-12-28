import { sleep } from '@/utils/time.utils'
import { config } from '@/core/config'
import { messageList } from '../network/messageList'
import { logger } from '../utils/logger'
import { Wrap } from './Wrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

class Wraps {
  /** Short, because the user waits for the signatures */
  private readonly INTERVAL = 2_000
  /** By msgHash */
  private readonly pendingWraps: Map<string, Wrap> = new Map()
  /** The rest of this round. New ones go on top, because hundreds can wait for weeks */
  private queue: Wrap[] = []

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async processAll() {
    this.queue = [...this.pendingWraps.values()]
    while (this.queue.length > 0) {
      const wrap = this.queue.pop()!
      await this.process(wrap).catch((e) => {
        const { trxId, opInTrx } = wrap.data
        logger.warning(`Deposit ${trxId}:${opInTrx} failed (will retry):`, e)
      })
    }
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async process(wrap: Wrap) {
    const { msgHash, chain, data, signatures } = wrap
    // A new one is in the queue twice
    if (!this.pendingWraps.has(msgHash)) {
      return
    }
    const { trxId, opInTrx } = data
    if (await chain.hasMinted(trxId, opInTrx)) {
      this.pendingWraps.delete(msgHash)
      return
    }
    if (wrap.isExpired()) {
      this.pendingWraps.delete(msgHash)
      const amount = `${(data.amount / 1000).toFixed(3)} ${data.symbol}`
      const end = new Date(data.deadline * 1000).toISOString()
      logger.warning(
        `Deposit ${trxId}:${opInTrx} of ${amount} from ${data.username} to ${data.address} ends at ${end}, and we saw no claim yet. Before you pay it back, check hasMinted after the end, see the README`
      )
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
      // Signing is slow and thousands can wait. It also fails in every round if our key
      // is not the one in the contract
      await sleep(50)
    }
    if (signatures.size < chain.multisigThreshold) {
      messageList.REQUEST_WRAP_SIGNATURES(msgHash)
      // Peers drop more than 100 messages per second
      await sleep(50)
    }
  }

  private async sign(wrap: Wrap, operator: string) {
    const signature = await wrap.chain.signMsgHash(wrap.msgHash)
    if ((await wrap.addSignature(operator, signature)) === 'added') {
      messageList.WRAP_SIGNATURES(wrap.msgHash, wrap.signatures.only(operator))
    }
  }

  /** Offer a deposit to the user until it is claimed or expired */
  public addWrap(wrap: Wrap) {
    this.pendingWraps.set(wrap.msgHash, wrap)
    this.queue.push(wrap)
    // Peers can find the deposit after us, so the first request can be too early
    setTimeout(() => this.queue.push(wrap), 10_000)
  }

  public getWrapByHash(msgHash: string) {
    return this.pendingWraps.get(msgHash)
  }

  public getAllPendingWraps() {
    return this.pendingWraps
  }
}

export const pendingWraps = new Wraps()
