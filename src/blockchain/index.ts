import { config } from '@/core/config'
import { EthereumService } from './ethereum/EthereumService'

const { hive, hiveGenesis, hbd, hbdGenesis } = (
  config.eth.testing ? config.eth.sepolia : config.eth.mainnet
).contract

// Add all chain services here (except HiveService)
export const addedChainServices = {
  ETHHIVE: new EthereumService(hive, 'HIVE', hiveGenesis),
  ETHHBD: new EthereumService(hbd, 'HBD', hbdGenesis),
}
