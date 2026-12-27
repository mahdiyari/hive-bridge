import { ethers } from 'ethers'
import { sleep } from '@/utils/time.utils'
import { config } from '@/core/config'
import { ChainName, ChainService } from '../types/chain.types'
import { messageList } from '../network/messageList'
import { logger } from '../utils/logger'
import { SignatureResult } from './Signatures'
import { verifyChainSignature } from './verifyChainSignature'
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
        const now = Date.now()
        if (wrap.timestamp < now - this.cutoff) {
          this.pendingWraps.delete(msgHash)
          continue
        }
        // The contract rejects signatures of removed signers
        const signers = await wrap.chainInstance.getSigners().catch(() => null)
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
        if (wrap.signatures.size < wrap.chainInstance.multisigThreshold) {
          messageList.REQUEST_WRAP_SIGNATURES(msgHash)
          await sleep(50)
        }
        // If older than 10 minutes, check if already minted
        if (wrap.timestamp < now - 600_000) {
          // An error must not hold back the wraps after this one
          const minted = await wrap.chainInstance
            .hasMinted(wrap.data.trxId, wrap.data.opInTrx)
            .catch(() => false)
          if (minted) {
            this.pendingWraps.delete(msgHash)
          }
          await sleep(50)
        }
      }
    } catch (e) {
      logger.debug(e)
    } finally {
      setTimeout(() => this.checkPendingWraps(), 20_000)
    }
  }

  public async addNewWrap(
    chainName: ChainName,
    symbol: 'HIVE' | 'HBD',
    chainInstance: ChainService,
    address: string,
    amount: number,
    trxId: string,
    opInTrx: number,
    username: string,
    msgHash: string,
    timestamp: number
  ) {
    if (Date.now() - timestamp > this.cutoff) {
      return
    }
    // Peers can send signatures as soon as the wrap is pending. If those had to wait for
    // the signers then all of them would be verified at once and block the node
    await chainInstance.getSigners()
    // Can be called again for the same wrap - keep the collected signatures
    if (!this.pendingWraps.has(msgHash)) {
      // Make sure the address is checksumed
      address = ethers.getAddress(address)
      const wrap = new Wrap(
        chainName,
        symbol,
        chainInstance,
        address,
        amount,
        trxId,
        opInTrx,
        username,
        msgHash,
        timestamp
      )
      this.pendingWraps.set(msgHash, wrap)
      // Get the signatures which were shared before we knew this wrap
      messageList.REQUEST_WRAP_SIGNATURES(msgHash)
    }
    await this.sign(this.pendingWraps.get(msgHash)!)
  }

  /** If we are operator, sign and broadcast our signature */
  private async sign(wrap: Wrap) {
    const { msgHash, chainInstance, signatures } = wrap
    if (!USERNAME || !ACTIVE_KEY || signatures.has(USERNAME)) {
      return
    }
    const signature = await chainInstance.signMsgHash(msgHash)
    const result = await this.addSignature(msgHash, signature, USERNAME)
    if (result === 'added') {
      messageList.WRAP_SIGNATURES(wrap)
    }
  }

  /**
   * Add a signature to the pending wrap after verification
   * Verifies the signature matches a signer of the contract - throws on RPC errors
   * @param msgHash - Hash of the wrap message
   * @param signature - Operator's signature
   * @param operator - Operator username
   */
  public async addSignature(
    msgHash: string,
    signature: string,
    operator: string
  ): Promise<SignatureResult> {
    const wrap = this.pendingWraps.get(msgHash)
    if (!wrap || wrap.signatures.has(operator)) {
      return 'ignored'
    }
    return verifyChainSignature(
      wrap.chainInstance,
      msgHash,
      signature,
      operator,
      wrap.signatures
    )
  }

  public getWrapByHash(msgHash: string) {
    return this.pendingWraps.get(msgHash)
  }

  public getAllPendingWraps() {
    return this.pendingWraps
  }
}

export const pendingWraps = new Wraps()
