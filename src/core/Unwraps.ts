import { PrivateKey } from 'hive-tx'
import { hiveService } from '@/blockchain/hive/HiveService'
import { getHiveSigners, hiveMultisigThreshold } from '@/network/Operators'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { messageList } from '@/network/messageList'
import { broadcast, buildPayout } from '@/utils/hive.utils'
import { sleep } from '@/utils/time.utils'
import { Burn, getAttempt, Unwrap } from './Unwrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

class Unwraps {
  private readonly INTERVAL = 10_000
  /** By their key */
  private readonly unwraps: Map<string, Unwrap> = new Map()

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async processAll() {
    for (const unwrap of this.unwraps.values()) {
      await this.process(unwrap).catch((e) => {
        logger.warning(`Failed to pay unwrap ${unwrap.key} (will retry):`, e)
      })
    }
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  private async process(unwrap: Unwrap) {
    const { key, burn, trx, signatures } = unwrap
    // The history has only irreversible transactions, so keep broadcasting until then
    if (hiveService.hasPayout(burn.memo)) {
      this.unwraps.delete(key)
      logger.info('Successful unwrap:', trx.transaction!.operations[0])
      return
    }
    if (unwrap.isExpired()) {
      if (key !== getAttempt(burn).key) {
        await this.addUnwrap(burn)
        this.unwraps.delete(key)
        logger.warning(`Unwrap ${key} expired before it was paid, trying again`)
      }
      return
    }
    signatures.prune(getHiveSigners())
    if (signatures.size < hiveMultisigThreshold) {
      messageList.REQUEST_HIVE_SIGNATURES(key)
      // Peers drop more than 100 messages per second
      await sleep(20)
      return
    }
    trx.transaction!.signatures = signatures.onePerKey
    await broadcast(trx)
  }

  /**
   * Sign the payout of a burn unless it is already paid.
   * Throws when it can't be sure, so it must be called again
   */
  public async addUnwrap(burn: Burn) {
    const { key, start } = getAttempt(burn)
    // This can take minutes, so check the history after it and sign at once
    const trx = await buildPayout(burn, start)
    // The previous attempts expired before the start. If they are not in the history
    // until then, they never will be
    if (hiveService.isPaid(burn.memo, start)) {
      return
    }
    // The same event can come again after an error
    if (this.unwraps.has(key)) {
      return
    }
    const unwrap = new Unwrap(burn, key, trx)
    this.unwraps.set(key, unwrap)
    // Get the signatures which were shared before we knew this unwrap
    messageList.REQUEST_HIVE_SIGNATURES(key)
    // If we are operator, sign and broadcast our signature
    if (ACTIVE_KEY && USERNAME) {
      const signature = PrivateKey.from(ACTIVE_KEY)
        .sign(unwrap.digest)
        .customToString()
      if (unwrap.addSignature(USERNAME, signature) === 'added') {
        messageList.HIVE_SIGNATURES(key, unwrap.signatures)
      }
    }
  }

  public getUnwrap(key: string) {
    return this.unwraps.get(key)
  }

  public getAllUnwraps() {
    return this.unwraps
  }
}

export const pendingUnwraps = new Unwraps()
