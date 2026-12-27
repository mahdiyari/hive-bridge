import { isDeepStrictEqual } from 'node:util'
import { HistoryItem, TransferBody } from '@/types/hive.types'
import { config } from '@/core/config'
import { hiveTime } from '@/utils/hive.utils'
import { callNode } from '@/utils/rpc.utils'

const MINUTE = 60_000
/** Read again every time, because the servers behind one address can differ by minutes */
export const OVERLAP = 10 * MINUTE

/**
 * The treasury history as one node shows it, which can be wrong.
 * Nodes number the same history differently and the numbers can change, so a number is
 * only used to get the next page
 */
export class NodeHistory {
  /** The node showed us all the transfers until this time */
  knownUntil = 0
  /** Memos of the transfers from the treasury */
  readonly payoutMemos: Set<string> = new Set()
  /** Why the last read failed */
  error = 'not read yet'

  constructor(readonly node: string) {}

  /**
   * Read from the newest item back to what is already known - throws on errors
   * @param start Nothing before this is needed
   * @param onTransfer Can be called again for the same transfer
   */
  async read(start: number, onTransfer: (transfer: TransferBody) => void) {
    const since = Math.max(start, this.knownUntil - OVERLAP)
    // Without new items only a block can prove that there is nothing new. Ask for it
    // before the items, so they are at least as new
    const isOld = Date.now() - this.knownUntil > 2 * MINUTE
    const blockTime = isOld ? await this.getBlockTime() : 0
    let limit = 10
    let page = await this.getPage(-1, limit)
    const newestTime = pastTime(page.at(-1)![1].timestamp)
    while (true) {
      for (const transfer of page.map(toTransfer)) {
        if (transfer) {
          onTransfer(transfer)
        }
      }
      const oldest = page[0]
      const [id, { timestamp }] = oldest
      // Only this is the end. A short page doesn't prove that there is nothing before it
      if (id === 0 || pastTime(timestamp) <= since) {
        break
      }
      // Hive rejects more than 1000 and a limit which goes below the first item
      limit = Math.min(limit * 10, 1000, id + 1)
      page = await this.getPage(id, limit)
      // The same item again, because another server with other numbers can answer
      if (page.length < 2 || !isDeepStrictEqual(page.at(-1), oldest)) {
        throw new Error('the history changed while reading it')
      }
    }
    // Not earlier, because a failed page leaves a gap
    this.knownUntil = Math.max(this.knownUntil, blockTime, newestTime)
  }

  /**
   * The history comes from another service than the blocks and can be behind.
   * Returns the time of a new block which the history has, or 0
   */
  private async getBlockTime() {
    const { last_irreversible_block_num } = await callNode(
      this.node,
      'condenser_api.get_dynamic_global_properties',
      []
    )
    const [operation] = await callNode(
      this.node,
      'condenser_api.get_ops_in_block',
      // A minute ago, because the servers behind one address are not equally fast
      [last_irreversible_block_num - 20, true]
    )
    // Every block has at least the reward of its producer
    return operation ? pastTime(operation.timestamp) : 0
  }

  /** All operations, because nodes need several times longer to find only the transfers */
  private async getPage(start: number, limit: number): Promise<HistoryItem[]> {
    const page = await callNode(
      this.node,
      'condenser_api.get_account_history',
      [config.hive.treasury, start, limit]
    )
    if (!page?.length) {
      throw new Error('the history is empty')
    }
    return page
  }
}

/**
 * A time in the future would count as known, and then we never read until there.
 * Some minutes are fine, because our own clock can be wrong
 */
const pastTime = (timestamp: string) => {
  const time = hiveTime(timestamp)
  if (time > Date.now() + OVERLAP) {
    throw new Error('a time is in the future, or the clock of this server is wrong')
  }
  return time
}

/** Only what we use, because the nodes must agree on all of it */
const toTransfer = ([, item]: HistoryItem): TransferBody | undefined => {
  const timestamp = pastTime(item.timestamp)
  const [type, { from, to, memo, amount }] = item.op
  if (type !== 'transfer') {
    return undefined
  }
  return {
    from,
    to,
    memo,
    amount,
    blockNum: item.block,
    timestamp,
    trxId: item.trx_id,
    trxInBlock: item.trx_in_block,
    opInTrx: item.op_in_trx,
  }
}
