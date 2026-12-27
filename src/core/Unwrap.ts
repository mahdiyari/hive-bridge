import { Transaction } from 'hive-tx'
import { config } from '@/core/config'
import { hiveTime } from '@/utils/hive.utils'
import { Signatures } from './Signatures'

/** A burn on another chain which must be paid once on Hive */
export interface Burn {
  /** Unique id of the burn - transaction hash:log index */
  id: string
  /** Transaction hash */
  trx: string
  /** Every payout of this burn has this memo and no other payout has it */
  memo: string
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
export class Unwrap {
  /** The operators sign this */
  readonly digest: Uint8Array
  readonly txId: string
  readonly signatures = new Signatures()
  readonly timestamp = Date.now()

  /** @param key From getAttempt() */
  constructor(
    readonly burn: Burn,
    readonly key: string,
    readonly trx: Transaction
  ) {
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
