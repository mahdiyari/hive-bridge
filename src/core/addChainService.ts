import { HiveService } from '@/blockchain/hive/HiveService'
import { config } from '@/core/config'
import { pendingUnwraps } from '@/core/Unwraps'
import { pendingWraps } from '@/core/Wraps'
import { ChainService } from '@/types/chain.types'
import {
  buildHiveTransfer,
  getAccount,
  isHiveUsername,
} from '@/utils/hive.utils'
import { logger } from '@/utils/logger'

const TREASURY = config.hive.treasury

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
    // Do not process amounts lower than minimum
    if (amount < config.general.minimumWrapAmount * 1000) {
      return
    }
    // Memo must start with chain name e.g. 'ETH:0x123...'
    const [chainName, address = ''] = detail.memo
      .split(':')
      .map((part) => part.trim())
    if (chainName.toLowerCase() !== chainService.name.toLowerCase()) {
      return
    }
    // Validate the provided address
    if (!chainService.isAddress(address)) {
      logger.warning(
        `Deposit ${trxId}:${opInTrx} of ${detail.amount} from ${
          detail.from
        } has an invalid address: ${JSON.stringify(address)}`
      )
      return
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
    logger.debug(`Detected Unwrap ${res.amount}:${res.username}:${res.trx}`)
    // Validate account
    const targetUsername = res.username.toLowerCase()
    const account = isHiveUsername(targetUsername)
      ? await getAccount(targetUsername)
      : undefined
    if (account?.name !== targetUsername) {
      logger.warning(
        `Unwrap ${res.trx} of ${
          res.amount
        } can't be paid, no such Hive account: ${JSON.stringify(res.username)}`
      )
      return
    }
    const amount = `${(Number(res.amount) / 1000).toFixed(3)} ${
      chainService.symbol
    }`
    const memo = `${chainService.name}:${res.trx}`
    const trx = await buildHiveTransfer(
      TREASURY,
      targetUsername,
      amount,
      memo,
      res.blockTime * 1000
    )
    await pendingUnwraps.addUnwrap(res.trx, trx)
  })

  // Start the service after adding listeners
  chainService.start()
}
