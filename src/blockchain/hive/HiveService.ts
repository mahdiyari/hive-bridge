import { config as configHiveTx } from 'hive-tx'
import { TransferBody, TransferHistory } from '@/types/hive.types'
import { config } from '@/core/config'
import { callMajority, checkHistoryReached } from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { runWithRetry } from '@/utils/retry.utils'
import { sleep } from '@/utils/time.utils'

export class HiveService {
  private readonly POLLING_INTERVAL = 5_000
  private readonly TREASURY = config.hive.treasury
  private readonly HISTORY_BATCH_SIZE = 1000
  private readonly HISTORY_POLLING_SIZE = 10
  private readonly event = new EventTarget()
  private readonly nodes = config.hive.nodes
  private readonly genesisBlock = config.hive.genesis
  private lastHistoryId = 0
  /** Last time when the history was read successfully */
  lastPolledAt = 0
  /** Memos of the transfers from the treasury */
  private readonly payoutMemos: Set<string> = new Set()
  /** All the payouts after this time are in payoutMemos */
  payoutsSince = Infinity
  private reading: Promise<unknown> = Promise.resolve()
  private nextRead?: Promise<void>

  constructor() {
    if (!config.eth.testing && this.nodes.length < 3) {
      throw new Error('At least 3 Hive nodes are required')
    }
    configHiveTx.nodes = this.nodes
    // Every quorum call waits for its slowest node
    configHiveTx.timeout = 5_000
  }

  /** Start HiveService and begin polling for transfer history */
  public async start() {
    await sleep(5000)
    this.poll()
  }

  /** The next poll starts after this one, otherwise a slow one moves lastHistoryId back */
  private async poll() {
    try {
      await this.refresh()
    } catch (e) {
      logger.warning('Failed fetching Hive history (will retry):', e)
    }
    setTimeout(() => this.poll(), this.POLLING_INTERVAL)
  }

  /**
   * Read the history again - throws on RPC errors.
   * The reads run one by one and the calls share the one which is not started yet
   */
  public refresh() {
    this.nextRead ??= this.reading.then(() => {
      this.nextRead = undefined
      const read = this.processHistory()
      this.reading = read.catch(() => {})
      return read
    })
    return this.nextRead
  }

  /** True if the treasury has an irreversible transfer with this memo, as of the last refresh */
  public hasPayout(memo: string) {
    return this.payoutMemos.has(memo)
  }

  /**
   * Check the current history for a payout, no matter which transaction it was in
   * - throws when the answer isn't certain
   * @param since The payout can't be older than this
   * @param until The history must be complete until this
   */
  public async isPaid(memo: string, since: number, until: number) {
    await checkHistoryReached(until)
    await this.refresh()
    if (since < this.payoutsSince && !this.hasPayout(memo)) {
      throw new Error(`${memo} is too old to know if it was paid`)
    }
    return this.hasPayout(memo)
  }

  /** Triggers on transfers to the bridge account with valid memo */
  public onTransfer(cb: (detail: TransferBody) => void | Promise<void>) {
    this.event.addEventListener('transfer', (e) => {
      const { detail } = e as CustomEvent<TransferBody>
      runWithRetry(`Transfer ${detail.trxId}:${detail.opInTrx}`, () =>
        cb(detail)
      )
    })
  }

  /** Fetch new transfers from the account history and dispatch an event for each */
  private async processHistory() {
    // One more day because the payout of a burn can't be older than the burn, but
    // the age of a burn is only estimated from its block number
    const oldest = Date.now() - config.general.wrapCutoff - 86_400_000
    const isNew = ([id, { timestamp }]: TransferHistory) =>
      id > this.lastHistoryId && toMs(timestamp) >= oldest

    let limit = this.HISTORY_POLLING_SIZE
    let page = await this.getTransferHistory(-1, limit)
    let transfers = page
    // Fetch older pages until reaching an item which doesn't need processing
    while (page.length === limit && page[0][0] > 0 && isNew(page[0])) {
      // History includes the start item as well so we don't want that again
      const start = page[0][0] - 1
      // Hive rejects a limit which goes below the first item
      limit = Math.min(this.HISTORY_BATCH_SIZE, start + 1)
      page = await this.getTransferHistory(start, limit)
      transfers = page.concat(transfers)
    }
    for (const transfer of transfers) {
      if (!isNew(transfer)) {
        continue
      }
      const { block: blockNum, trx_id, op_in_trx, op, timestamp } = transfer[1]
      if (op[1].from === this.TREASURY) {
        this.payoutMemos.add(op[1].memo)
      } else if (blockNum >= this.genesisBlock) {
        const detail: TransferBody = {
          ...op[1],
          blockNum,
          timestamp: toMs(timestamp),
          trxId: trx_id,
          opInTrx: op_in_trx,
        }
        this.event.dispatchEvent(new CustomEvent('transfer', { detail }))
      }
    }
    if (transfers.length > 0) {
      this.lastHistoryId = Math.max(
        this.lastHistoryId,
        transfers[transfers.length - 1][0]
      )
    }
    this.payoutsSince = Math.min(this.payoutsSince, oldest)
    this.lastPolledAt = Date.now()
  }

  private async getTransferHistory(start: number, count: number) {
    return <TransferHistory[]>(
      await callMajority('condenser_api.get_account_history', [
        this.TREASURY,
        start,
        count,
        4,
      ])
    )
  }
}

const toMs = (timestamp: string) => new Date(timestamp + '.000Z').getTime()

export const hiveService = new HiveService()
