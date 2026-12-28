import { Transaction } from 'hive-tx'
import { config } from '@/core/config'
import { ChainService, UnwrapEvent } from '@/types/chain.types'
import { hiveTime } from '@/utils/hive.utils'
import { Signatures } from './Signatures'

export const WAITS_FOR_TURN = 'waits for its turn, the biggest burns are first'

/** A burn on another chain which must be paid once on Hive */
export class Burn {
  /** Unique id of the burn - transaction hash:log index */
  readonly id: string
  /** Transaction hash */
  readonly trx: string
  /** Every payout of this burn has this memo and no other payout has it */
  readonly memo: string
  readonly to: string
  readonly value: number
  /** e.g. "1.000 HIVE" */
  readonly amount: string
  /** Block time in ms */
  readonly time: number
  /** The current attempt to pay it */
  payout?: Payout
  /** Why it isn't paid yet */
  status = WAITS_FOR_TURN
  /** The node will not pay it */
  byHand = false
  /** The loop skips it until then. By performance.now(), because the clock can jump */
  restsUntil = 0
  /** The last rest, the next one is longer */
  delay = 0

  constructor(readonly chain: ChainService, event: UnwrapEvent) {
    const { trx, logIndex, blockTime, amount, username } = event
    // One transaction can have several burns
    this.id = `${trx}:${logIndex}`
    this.trx = trx
    this.memo = `${chain.name}:${this.id}`
    this.to = username.toLowerCase()
    this.value = Number(amount) / 1000
    this.amount = `${this.value.toFixed(3)} ${chain.symbol}`
    this.time = blockTime * 1000
  }
}

/**
 * A Hive transaction is valid for 24 hours at most. If a burn is not paid by then,
 * the operators sign a new transaction for the next interval. The one hour gap
 * gives time to know for sure that the previous one was not included
 */
const ATTEMPT_INTERVAL = config.hive.transaction.expirationMs + 3_700_000

/** The key identifies the current attempt in P2P messages */
export const getAttempt = ({ id, time }: Burn) => {
  const attempt = Math.floor((Date.now() - time) / ATTEMPT_INTERVAL)
  return {
    key: attempt === 0 ? id : `${id}/${attempt}`,
    start: time + attempt * ATTEMPT_INTERVAL,
  }
}

/** One attempt to pay a burn */
export class Payout {
  /** The operators sign this */
  readonly digest: Uint8Array
  readonly txId: string
  readonly signatures = new Signatures()

  /** @param key From getAttempt() */
  constructor(readonly key: string, readonly trx: Transaction) {
    const { digest, txId } = trx.digest()
    this.digest = digest
    this.txId = txId
  }

  /** Verify the signature and add it */
  addSignature(operator: string, signature: string) {
    return this.signatures.addForHive(this.digest, operator, signature)
  }

  isExpired() {
    return Date.now() >= hiveTime(this.trx.transaction!.expiration)
  }
}
