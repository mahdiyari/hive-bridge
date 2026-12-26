import { PrivateKey } from 'hive-tx'
import { hiveService } from '@/blockchain/hive/HiveService'
import {
  getHiveSigners,
  hiveMultisigThreshold,
  operators,
} from '@/network/Operators'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { messageList } from '@/network/messageList'
import { changeHiveNode } from '@/utils/hive.utils'
import { verifyHiveSignature } from '@/utils/signature.utils'
import { sleep } from '@/utils/time.utils'
import { SignatureResult } from './Signatures'
import { Burn, getAttempt, Unwrap } from './Unwrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

class Unwraps {
  private readonly INTERVAL = 10_000
  /** By the key of getAttempt() */
  private readonly unwraps: Map<string, Unwrap> = new Map()

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async processAll() {
    try {
      if (this.unwraps.size > 0) {
        // Broadcast to another node every time, one can accept and never share it
        changeHiveNode()
        await hiveService.refresh()
      }
      for (const [key, unwrap] of this.unwraps) {
        await this.process(key, unwrap).catch((e) => {
          logger.warning(`Failed to pay unwrap ${key} (will retry):`, e)
        })
      }
    } catch (e) {
      logger.warning('Failed to check the payouts (will retry):', e)
    } finally {
      setTimeout(() => this.processAll(), this.INTERVAL)
    }
  }

  private async process(key: string, unwrap: Unwrap) {
    // The history has only irreversible transactions, so keep broadcasting until then
    if (hiveService.hasPayout(unwrap.burn.memo)) {
      this.unwraps.delete(key)
      logger.info('Successful unwrap:', unwrap.trx.transaction?.operations[0])
      return
    }
    if (this.isPaidByOtherVersion(unwrap.burn)) {
      this.unwraps.delete(key)
      return
    }
    if (unwrap.isExpired()) {
      if (key !== getAttempt(unwrap.burn).key) {
        logger.warning(`Unwrap ${key} expired before it was paid, trying again`)
        await this.addUnwrap(unwrap.burn)
        this.unwraps.delete(key)
      }
      return
    }
    unwrap.signatures.prune(getHiveSigners())
    if (unwrap.signatures.size < hiveMultisigThreshold) {
      messageList.REQUEST_HIVE_SIGNATURES(key)
      // Peers drop more than 100 messages per second
      await sleep(20)
      return
    }
    unwrap.trx.transaction!.signatures = unwrap.signatures.onePerKey
    // hive-tx ignores the error when it is already broadcasted
    await unwrap.trx.broadcast()
  }

  /**
   * Sign the payout of a burn unless it is already paid.
   * Throws when it can't be sure, so it must be called again
   */
  public async addUnwrap(burn: Burn) {
    const { key, start } = getAttempt(burn)
    // Order is important. Hive must have irreversible blocks after the start, which
    // means the previous attempts are expired, and only then read the history
    const unwrap = await Unwrap.build(burn, start)
    if (await hiveService.isPaid(burn.memo, start)) {
      return
    }
    if (this.isPaidByOtherVersion(burn)) {
      return
    }
    const existing = this.unwraps.get(key)
    if (existing && existing.burn.otherMemo !== burn.otherMemo) {
      // Only burns without a log index in their id
      logger.warning(`${key} has several burns, pay by hand:`, existing.burn)
    }
    if (existing?.txId === unwrap.txId) {
      return
    }
    this.unwraps.set(key, unwrap)
    // Get the signatures which were shared before we knew this unwrap
    messageList.REQUEST_HIVE_SIGNATURES(key)
    // If we are operator, sign and broadcast our signature
    if (ACTIVE_KEY && USERNAME) {
      const signature = PrivateKey.from(ACTIVE_KEY)
        .sign(unwrap.digest)
        .customToString()
      if (this.addSignature(USERNAME, key, signature) === 'added') {
        messageList.HIVE_SIGNATURES(key, unwrap.signatures)
      }
    }
  }

  /**
   * Operators with another logIndexFromBlock can pay a burn before us. Without a log
   * index that memo doesn't tell which burn of the transaction was paid
   */
  private isPaidByOtherVersion({ id, otherMemo }: Burn) {
    if (!hiveService.hasPayout(otherMemo)) {
      return false
    }
    logger.warning(
      `Not paying unwrap ${id}, another version paid it with the memo ${otherMemo}. Check it by hand`
    )
    return true
  }

  public getUnwrap(key: string) {
    return this.unwraps.get(key)
  }

  /**
   * Verify the signature and add to the unwrap
   * @param operator Username of the signer
   * @param key Key of the unwrap attempt
   * @param signature Hive signature
   */
  public addSignature(
    operator: string,
    key: string,
    signature: string
  ): SignatureResult {
    const unwrap = this.unwraps.get(key)
    const signer = operators.get(operator)?.publicKey
    // Recovering a key is slow so do every other check first
    if (!unwrap || !signer || unwrap.signatures.has(operator)) {
      return 'ignored'
    }
    const valid = verifyHiveSignature(signature, unwrap.digest, signer)
    if (!valid) {
      return 'invalid'
    }
    unwrap.signatures.set(operator, { signer, signature: valid })
    return 'added'
  }

  public getAllUnwraps() {
    return this.unwraps
  }
}

export const pendingUnwraps = new Unwraps()
