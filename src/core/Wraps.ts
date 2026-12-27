import { sleep } from '@/utils/time.utils'
import { config } from '@/core/config'
import { messageList } from '../network/messageList'
import { logger } from '../utils/logger'
import { Signatures } from './Signatures'
import { Wrap } from './Wrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

class Wraps {
  /** Short, because the user waits for the signatures */
  private readonly INTERVAL = 2_000
  /** By msgHash */
  private readonly pendingWraps: Map<string, Wrap> = new Map()

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async processAll() {
    for (const wrap of this.pendingWraps.values()) {
      await this.process(wrap).catch((e) => {
        const { trxId, opInTrx } = wrap.data
        logger.warning(`Deposit ${trxId}:${opInTrx} failed (will retry):`, e)
      })
    }
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async process(wrap: Wrap) {
    const { msgHash, chain, data, signatures } = wrap
    if (await chain.hasMinted(data.trxId, data.opInTrx)) {
      this.pendingWraps.delete(msgHash)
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
      // Only ours, because peers repeat a message only if every signature in it is new
      const ours = new Signatures([[operator, wrap.signatures.get(operator)!]])
      messageList.WRAP_SIGNATURES(wrap.msgHash, ours)
    }
  }

  /** Offer a deposit to the user until it is claimed */
  public addWrap(wrap: Wrap) {
    this.pendingWraps.set(wrap.msgHash, wrap)
  }

  public getWrapByHash(msgHash: string) {
    return this.pendingWraps.get(msgHash)
  }

  public getAllPendingWraps() {
    return this.pendingWraps
  }
}

export const pendingWraps = new Wraps()
