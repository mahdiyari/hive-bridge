import { HiveService } from '@/blockchain/hive/HiveService'
import { config } from '@/core/config'
import { pendingUnwraps } from '@/core/Unwraps'
import { pendingWraps } from '@/core/Wraps'
import { ChainService } from '@/types/chain.types'
import { getAccount, isHiveUsername } from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { sleep } from '@/utils/time.utils'

/**
 * Handle the wraps and unwraps of a chain.
 * The handlers return on items which can never be processed and throw on
 * temporary errors, because a throw is retried
 */
export const addChainService = (
  hiveService: HiveService,
  chainService: ChainService
) => {
  const contractSymbol = chainService.symbol
  // Handle wraps
  hiveService.onTransfer(async (detail) => {
    const [value, symbol] = detail.amount.split(' ')
    if (symbol !== contractSymbol) {
      return
    }
    const { trxId, opInTrx } = detail
    logger.debug(
      `Detected Hive transfer ${detail.from}:${detail.amount}:${
        detail.memo
      }@${new Date(detail.timestamp).toISOString()}`
    )
    // Convert decimal into integer - 16.001 * 1000 = 16001.000000000002
    const amount = Math.round(Number(value) * 1000)
    const ignore = (reason: string) => {
      if (!detail.memo.startsWith('governance:')) {
        logger.warning(
          `Ignored deposit ${trxId}:${opInTrx} of ${detail.amount} from ${detail.from}: ${reason}`
        )
      }
    }
    // Do not process amounts lower than minimum
    if (amount < config.general.minimumWrapAmount * 1000) {
      return ignore('lower than minimum')
    }
    // Memo must start with chain name e.g. 'ETH:0x123...'
    const [chainName, address = ''] = detail.memo
      .split(':')
      .map((part) => part.trim())
    if (chainName.toLowerCase() !== chainService.name.toLowerCase()) {
      return ignore('memo without a chain name')
    }
    // Validate the provided address
    if (!chainService.isAddress(address)) {
      return ignore(`invalid address ${JSON.stringify(address)}`)
    }
    const hasMinted = await chainService.hasMinted(trxId, opInTrx)
    if (hasMinted) {
      return
    }
    const msgHash = chainService.hashWrapMsg(address, amount, trxId, opInTrx)
    logger.debug(`Add to pendingWraps ${address}:${amount}:${trxId}`)
    await pendingWraps.addNewWrap(
      chainService.name,
      contractSymbol,
      chainService,
      address,
      amount,
      trxId,
      opInTrx,
      detail.from,
      msgHash,
      detail.timestamp
    )
  })

  // Handle unwraps
  chainService.onUnwrap(async (res) => {
    const { trx } = res
    // One transaction can have several burns. The operators must agree on the id, so
    // the format changes at a block instead of when each of them upgrades
    const ids = [trx, `${trx}:${res.logIndex}`]
    if (res.blockNum >= chainService.logIndexFromBlock) {
      ids.reverse()
    }
    const [id, otherId] = ids
    logger.debug(`Detected Unwrap ${res.amount}:${res.username}:${id}`)
    const memo = `${chainService.name}:${id}`
    const time = res.blockTime * 1000
    // Most of the burns are already paid when the node starts
    if (hiveService.isPaid(memo, time)) {
      return
    }
    if (time < hiveService.payoutsSince) {
      logger.warning(`Unwrap ${id} is too old to know if it was paid`)
      return
    }
    // The operators pause the contract when something is wrong. New burns are impossible
    // then, and the ones from just before the pause wait here until it ends. Payouts
    // which we already signed go on, and so do deposits, because the contract itself
    // refuses their claims
    if (chainService.paused) {
      logger.info(`Unwrap ${id} waits until the contract is not paused`)
    }
    // Not an error, because retries of thousands of burns would fill the log
    while (chainService.paused) {
      await sleep(10_000)
    }
    // Validate account
    const targetUsername = res.username.toLowerCase()
    const account = isHiveUsername(targetUsername)
      ? await getAccount(targetUsername)
      : undefined
    if (account?.name !== targetUsername) {
      logger.warning(
        `Unwrap ${id} of ${
          res.amount
        } can't be paid, no such Hive account: ${JSON.stringify(res.username)}`
      )
      return
    }
    const amount = `${(Number(res.amount) / 1000).toFixed(3)} ${
      chainService.symbol
    }`
    await pendingUnwraps.addUnwrap({
      id,
      trx,
      memo,
      otherMemo: `${chainService.name}:${otherId}`,
      to: targetUsername,
      amount,
      time,
    })
  })

  // Start the service after adding listeners
  chainService.start()
}
