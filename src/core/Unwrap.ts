import { Transaction } from 'hive-tx'
import { config } from '@/core/config'
import { buildHiveTransfer } from '@/utils/hive.utils'
import { Signatures } from './Signatures'

const { treasury, transaction } = config.hive

/** A burn on another chain which must be paid once on Hive */
export interface Burn {
  /** Unique id of the burn - transaction hash:log index */
  id: string
  /** Transaction hash */
  trx: string
  /** Every payout of this burn has this memo and no other payout has it */
  memo: string
  /** Nodes with another logIndexFromBlock pay with this one */
  otherMemo: string
  to: string
  /** e.g. "1.000 HIVE" */
  amount: string
  /** Block time in ms */
  time: number
}

/**
 * A Hive transaction is valid for 24 hours at most. If a burn is not paid by then,
 * the operators sign a new transaction for the next interval. The one hour gap
 * gives time to know for sure that the previous one was not included
 */
const ATTEMPT_INTERVAL = transaction.expirationMs + 3_700_000

/** The key identifies the current attempt in P2P messages */
export const getAttempt = ({ id, time }: Burn) => {
  const attempt = Math.max(
    0,
    Math.floor((Date.now() - time) / ATTEMPT_INTERVAL)
  )
  return {
    key: attempt === 0 ? id : `${id}/${attempt}`,
    start: time + attempt * ATTEMPT_INTERVAL,
  }
}

/** One attempt to pay a burn */
export class Unwrap {
  public readonly digest: Uint8Array
  public readonly txId: string
  public readonly signatures = new Signatures()
  public readonly timestamp = Date.now()

  constructor(public readonly burn: Burn, public readonly trx: Transaction) {
    const { digest, txId } = trx.digest()
    this.digest = digest
    this.txId = txId
  }

  static async build(burn: Burn, start: number) {
    const { to, amount, memo } = burn
    return new Unwrap(
      burn,
      await buildHiveTransfer(treasury, to, amount, memo, start)
    )
  }

  public isExpired() {
    const { expiration } = this.trx.transaction!
    return Date.now() >= new Date(expiration + '.000Z').getTime()
  }
}
