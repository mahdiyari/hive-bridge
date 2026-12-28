import { config } from '@/core/config'
import { EthereumService } from './ethereum/EthereumService'
import { hiveService } from './hive/HiveService'

const { hive, hiveGenesis, hbd, hbdGenesis } = config.eth.network.contract

// Add all chain services here (except HiveService)
export const addedChainServices = {
  ETHHIVE: new EthereumService(hive, 'HIVE', hiveGenesis),
  ETHHBD: new EthereumService(hbd, 'HBD', hbdGenesis),
}

export const MAX_POLL_AGE = 5 * 60 * 1000

/** Every chain was read until a recent block, so we can sign */
export const isUpToDate = () =>
  hiveService.isUpToDate &&
  Object.values(addedChainServices).every(
    ({ lastPolledAt }) => Date.now() - lastPolledAt < MAX_POLL_AGE
  )
