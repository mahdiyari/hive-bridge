import { PrivateKey } from 'hive-tx'
import { hiveService } from '@/blockchain/hive/HiveService'
import { getHiveSigners, hiveMultisigThreshold } from '@/network/Operators'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { messageList } from '@/network/messageList'
import {
  broadcast,
  buildPayout,
  getAccount,
  NoCreditsError,
} from '@/utils/hive.utils'
import { isNewReason, toReason } from '@/utils/reason.utils'
import { sleep } from '@/utils/time.utils'
import { governance } from '@/governance/Governance'
import { Burn, getAttempt, Payout, WAITS_FOR_TURN } from './Unwrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

/** Every burn stays here until its payout is irreversible */
class Unwraps {
  private readonly INTERVAL = 2_000
  private readonly MAX_ROUND = 10_000
  private readonly MIN_DELAY = 10_000
  private readonly MAX_DELAY = 600_000
  /** Older ones can be paid already in a way which we don't recognize */
  private readonly burnsSince = Date.now() - config.general.burnCutoff
  /** By their id */
  readonly burns: Map<string, Burn> = new Map()

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  public addBurn(burn: Burn) {
    // We don't know if these are paid. We see some, because the first read of Ethereum is
    // measured in blocks and goes back some days more
    if (burn.time < hiveService.payoutsSince) {
      return
    }
    // The same event can come again after an error
    if (!this.burns.has(burn.id)) {
      this.burns.set(burn.id, burn)
    }
  }

  /**
   * The biggest first, and from the top again after a short time. So a flood of tiny
   * burns can't hold up the others
   */
  private async processAll() {
    this.forgetPaid()
    const start = performance.now()
    const due = [...this.burns.values()]
      .filter(({ byHand, restsUntil }) => !byHand && restsUntil <= start)
      .sort((a, b) => b.value - a.value)
    for (const burn of due) {
      if (performance.now() > start + this.MAX_ROUND) {
        break
      }
      // A smaller payout would take the next resource credits of the treasury, so try only
      // this one until Hive accepts it
      if (!(await this.process(burn))) {
        const others = due.slice(due.indexOf(burn) + 1)
        others.forEach((other) => (other.status = WAITS_FOR_TURN))
        break
      }
    }
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  /** The history has only irreversible transactions, so keep broadcasting until then */
  private forgetPaid() {
    for (const [id, { memo, amount, to, payout }] of this.burns) {
      if (hiveService.hasPayout(memo)) {
        this.burns.delete(id)
        // Most of the burns are already paid when the node starts
        if (payout) {
          logger.info(`Paid unwrap ${id}: ${amount} to ${to}`)
        }
      }
    }
  }

  /**
   * Do the next step for a burn, and rest longer after every one - never rejects.
   * Returns false without a rest if the treasury has no resource credits left
   */
  private async process(burn: Burn) {
    const before = burn.status
    try {
      burn.status = await this.pay(burn)
    } catch (e) {
      burn.status = toReason(e)
      if (isNewReason(burn.status, before)) {
        logger.warning(
          `Unwrap ${burn.id} is not paid yet: ${(e as Error).message}`
        )
      }
      if (e instanceof NoCreditsError) {
        return false
      }
    }
    const { MIN_DELAY, MAX_DELAY } = this
    burn.delay = Math.min(Math.max(burn.delay * 2, MIN_DELAY), MAX_DELAY)
    burn.restsUntil = performance.now() + burn.delay
    return true
  }

  /** Returns or throws why the burn is not paid yet */
  private async pay(burn: Burn) {
    const { key, start } = getAttempt(burn)
    if (burn.payout?.key !== key) {
      if (!hiveService.isUpToDate) {
        return 'waits until the Hive nodes show the last minutes'
      }
      await this.startAttempt(burn, key, start)
    }
    const payout = burn.payout!
    const { signatures, trx } = payout
    if (payout.isExpired()) {
      return 'expired, the next attempt starts an hour later'
    }
    signatures.prune(getHiveSigners())
    // Peers drop more than 100 messages per second, so sleep after each one
    if (!signatures.has(USERNAME!)) {
      const obstacle = this.sign(burn, payout, start)
      if (obstacle) {
        return obstacle
      }
      await sleep(50)
    }
    if (signatures.size < hiveMultisigThreshold) {
      messageList.REQUEST_HIVE_SIGNATURES(key)
      await sleep(50)
    }
    // Again, because the answers can come during the sleep
    if (signatures.size < hiveMultisigThreshold) {
      return `has ${signatures.size} of ${hiveMultisigThreshold} signatures`
    }
    // Otherwise many burns use up the resource credits first. It doesn't stop a thief with a
    // key: everyone can broadcast a signed payout. Only enough Hive Power helps against him
    if ([...governance.proposals.values()].some((p) => p.needsCredits)) {
      return 'waits until the treasury has the resource credits for new signers'
    }
    trx.transaction!.signatures = signatures.onePerKey
    await broadcast(trx)
    return 'sent to Hive, waits until it is irreversible'
  }

  private async startAttempt(burn: Burn, key: string, start: number) {
    const { id, to, time } = burn
    if (time < this.burnsSince) {
      burn.byHand = true
      throw new Error(
        'too old, check if it was paid in another way and pay by hand'
      )
    }
    if (!(await getAccount(to))) {
      burn.byHand = true
      throw new Error('no such Hive account, pay by hand')
    }
    const trx = await buildPayout(burn, start)
    if (burn.payout) {
      logger.warning(`Unwrap ${id} expired before it was paid, trying again`)
    }
    burn.payout = new Payout(key, trx)
    burn.delay = 0
  }

  /**
   * Add and share our signature. Returns why if it must wait. Not async, because nothing
   * can happen between the check of the history and the signature then
   */
  private sign({ chain, memo }: Burn, payout: Payout, start: number) {
    // The operators pause the contract when something is wrong. New burns are impossible
    // then, and the ones from just before the pause wait. Payouts which we already signed
    // go on, and so do deposits, because the contract itself refuses their claims
    if (chain.paused) {
      return 'waits until the contract is not paused'
    }
    if (!ACTIVE_KEY) {
      return
    }
    // The previous attempts expired before the start. If they are not in the history until
    // then, they never will be. Our own clock can't prove that, because it can be wrong
    if (hiveService.isPaid(memo, start)) {
      return 'is already paid'
    }
    // It only counts if we are an operator, which can also happen after the burn
    const { key, digest, signatures } = payout
    const signature = PrivateKey.from(ACTIVE_KEY).sign(digest).customToString()
    if (payout.addSignature(USERNAME!, signature) === 'added') {
      messageList.HIVE_SIGNATURES(key, signatures.only(USERNAME!))
    }
  }

  /** @param key Of the current attempt */
  public getPayout(key: string) {
    const payout = this.burns.get(key.split('/')[0])?.payout
    return payout?.key === key ? payout : undefined
  }
}

export const pendingUnwraps = new Unwraps()
