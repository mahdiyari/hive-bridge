import { Transaction } from 'hive-tx'
import { Signatures } from './Signatures'

export class Unwrap {
  public trx: Transaction
  public digest: Uint8Array
  public txId: string
  public signatures = new Signatures()
  public timestamp: number

  constructor(trx: Transaction) {
    this.trx = trx
    const { digest, txId } = trx.digest()
    this.digest = digest
    this.txId = txId
    this.timestamp = Date.now()
  }
}
