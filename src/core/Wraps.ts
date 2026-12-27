import { sleep } from '@/utils/time.utils'
import { config } from '@/core/config'
import { messageList } from '../network/messageList'
import { logger } from '../utils/logger'
import { Wrap } from './Wrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

class Wraps {
  private readonly pendingWraps: Map<string, Wrap> = new Map()

  private readonly cutoff = config.general.wrapCutoff

  constructor() {
    setTimeout(() => this.checkPendingWraps(), 30_000)
  }

  // Check and remove already minted pending wraps
  private async checkPendingWraps() {
    try {
      for (const [msgHash, wrap] of this.pendingWraps) {
        const { trxId, opInTrx } = wrap.data
        if (
          wrap.timestamp < Date.now() - this.cutoff ||
          (await wrap.chain.hasMinted(trxId, opInTrx))
        ) {
          this.pendingWraps.delete(msgHash)
          continue
        }
        // The contract rejects signatures of removed signers
        const signers = await wrap.chain.getSigners().catch(() => null)
        if (signers) {
          wrap.signatures.prune(signers)
          // We can become a signer after the wrap
          if (
            signers.some(([username]) => username === USERNAME) &&
            !wrap.signatures.has(USERNAME!)
          ) {
            await this.sign(wrap)
            // It fails every time if our key is not the one in the contract
            await sleep(50)
          }
        }
        // Ask for signatures of the pending wrap if not enough signatures present
        if (wrap.signatures.size < wrap.chain.multisigThreshold) {
          messageList.REQUEST_WRAP_SIGNATURES(msgHash)
          await sleep(50)
        }
      }
    } catch (e) {
      logger.debug(e)
    } finally {
      setTimeout(() => this.checkPendingWraps(), 20_000)
    }
  }

  public async addWrap(wrap: Wrap) {
    const { msgHash } = wrap
    if (Date.now() - wrap.timestamp > this.cutoff) {
      return
    }
    // Peers can send signatures as soon as the wrap is pending. If those had to wait for
    // the signers then all of them would be verified at once and block the node
    await wrap.chain.getSigners()
    // Can be called again for the same wrap - keep the collected signatures
    if (!this.pendingWraps.has(msgHash)) {
      this.pendingWraps.set(msgHash, wrap)
      // Get the signatures which were shared before we knew this wrap
      messageList.REQUEST_WRAP_SIGNATURES(msgHash)
    }
    await this.sign(this.pendingWraps.get(msgHash)!)
  }

  /** If we are operator, sign and broadcast our signature */
  private async sign(wrap: Wrap) {
    const { msgHash, chain, signatures } = wrap
    if (!USERNAME || !ACTIVE_KEY || signatures.has(USERNAME)) {
      return
    }
    const signature = await chain.signMsgHash(msgHash)
    if ((await wrap.addSignature(USERNAME, signature)) === 'added') {
      messageList.WRAP_SIGNATURES(msgHash, signatures)
    }
  }

  public getWrapByHash(msgHash: string) {
    return this.pendingWraps.get(msgHash)
  }

  public getAllPendingWraps() {
    return this.pendingWraps
  }
}

export const pendingWraps = new Wraps()
