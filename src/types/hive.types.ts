/** One item of the condenser_api.get_account_history */
export type HistoryItem = [
  number,
  {
    op: [string, any]
    block: number
    trx_id: string
    trx_in_block: number
    op_in_trx: number
    timestamp: string
  }
]

export interface TransferBody {
  from: string
  to: string
  memo: string
  amount: string
  blockNum: number
  /** Time of the block in ms */
  timestamp: number
  trxId: string
  trxInBlock: number
  opInTrx: number
}
