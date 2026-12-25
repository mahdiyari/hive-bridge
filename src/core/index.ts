import { addChainService } from '@/core/addChainService'
import { sleep } from '@/utils/time.utils'
import { p2pNetwork } from '@/network/P2PNetwork'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { addedChainServices } from '../blockchain'
import { HiveService } from '../blockchain/hive/HiveService'
import { operators } from '../network/Operators'
import { Governance } from '../governance/Governance'

const TREASURY = config.hive.treasury

if (config.hive.operator.username && config.hive.operator.activeKey) {
  logger.info(
    'This node is running as operator by:',
    config.hive.operator.username
  )
}

logger.info(`Treasury Hive account: ${TREASURY}`)

p2pNetwork.start()
// Wait for p2p network
await sleep(5000)
// Wait for operators list to propogate
while (operators.size === 0) {
  await sleep(100)
}

const hiveService = new HiveService()

// Initialize governance system
new Governance(hiveService)

for (const chainService of Object.values(addedChainServices)) {
  addChainService(hiveService, chainService)
}

// Start hive service afterwards to not miss any transfers
hiveService.start()
