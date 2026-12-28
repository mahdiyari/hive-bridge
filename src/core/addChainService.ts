import { HiveService } from '@/blockchain/hive/HiveService'
import { config } from '@/core/config'
import { Burn } from '@/core/Unwrap'
import { pendingUnwraps } from '@/core/Unwraps'
import { Wrap } from '@/core/Wrap'
import { pendingWraps } from '@/core/Wraps'
import { ChainService } from '@/types/chain.types'
import { TransferBody } from '@/types/hive.types'
import { logger } from '@/utils/logger'

/**
 * Handle the wraps and unwraps of a chain.
 * addDeposit() returns on deposits which can never be processed and throws on temporary
 * errors, because a throw is retried
 */
export const addChainService = (
  hiveService: HiveService,
  chainService: ChainService
) => {
  hiveService.onTransfer((transfer) => addDeposit(chainService, transfer))
  chainService.onUnwrap((event) =>
    pendingUnwraps.addBurn(new Burn(chainService, event))
  )
  // Start the service after adding listeners
  chainService.start()
}

/** Every transfer to the treasury comes here, once for each contract */
const addDeposit = async (chain: ChainService, transfer: TransferBody) => {
  const { trxId, opInTrx, from, memo } = transfer
  const [value, symbol] = transfer.amount.split(' ')
  if (symbol !== chain.symbol || memo.startsWith('governance:')) {
    return
  }
  const deposit = `deposit ${trxId}:${opInTrx} of ${transfer.amount} from ${from}`
  logger.debug(`Detected ${deposit}: ${memo}`)
  const ignore = (reason: string) =>
    logger.warning(`Ignored ${deposit}: ${reason}`)
  if (transfer.blockNum < chain.genesis) {
    return ignore('it is from before the genesis of the contract')
  }
  // Convert decimal into integer - 16.001 * 1000 = 16001.000000000002
  const amount = Math.round(Number(value) * 1000)
  if (amount < config.general.minimumWrapAmount * 1000) {
    return ignore('lower than minimum')
  }
  // Memo must start with chain name e.g. 'ETH:0x123...'
  const [chainName, address = ''] = memo.split(':').map((part) => part.trim())
  if (chainName.toLowerCase() !== chain.name.toLowerCase()) {
    return ignore('memo without a chain name')
  }
  if (!chain.isAddress(address)) {
    return ignore(`invalid address ${JSON.stringify(address)}`)
  }
  // The signers are known after this too. If the signatures of peers had to wait for them,
  // then all of those would be verified at once and block the node
  const isClaimed = await chain.hasMinted(trxId, opInTrx)
  const wrap = new Wrap(chain, address, amount, transfer)
  // For expired ones the claim can be too old for the first read
  if (!isClaimed && !wrap.isExpired()) {
    pendingWraps.addWrap(wrap)
  }
}
