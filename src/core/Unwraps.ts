import { PrivateKey } from 'hive-tx'
import { hiveService } from '@/blockchain/hive/HiveService'
import { getHiveSigners, hiveMultisigThreshold } from '@/network/Operators'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { messageList } from '@/network/messageList'
import { broadcast } from '@/utils/hive.utils'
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
    for (const [key, unwrap] of this.unwraps) {
      await this.process(key, unwrap).catch((e) => {
        logger.warning(`Failed to pay unwrap ${key} (will retry):`, e)
      })
    }
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async process(key: string, unwrap: Unwrap) {
    // The history has only irreversible transactions, so keep broadcasting until then
    if (hiveService.hasPayout(unwrap.burn.memo)) {
      this.unwraps.delete(key)
      logger.info('Successful unwrap:', unwrap.trx.transaction?.operations[0])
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
    await broadcast(unwrap.trx)
  }

  /**
   * Sign the payout of a burn unless it is already paid.
   * Throws when it can't be sure, so it must be called again
   */
  public async addUnwrap(burn: Burn) {
    const { key, start } = getAttempt(burn)
    // This can take minutes, so check the history after it and sign at once
    const unwrap = await Unwrap.build(burn, start)
    // The previous attempts expired before the start. If they are not in the history
    // until then, they never will be
    if (hiveService.isPaid(burn.memo, start)) {
      return
    }
    // The same event can come again after an error
    if (this.unwraps.has(key)) {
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
    if (!unwrap) {
      return 'ignored'
    }
    return unwrap.signatures.addForHive(unwrap.digest, operator, signature)
  }

  public getAllUnwraps() {
    return this.unwraps
  }
}

export const pendingUnwraps = new Unwraps()
