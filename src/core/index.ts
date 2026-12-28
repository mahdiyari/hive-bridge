import { addChainService } from '@/core/addChainService'
import { API } from '@/network/API'
import { startHeartbeat } from '@/network/heartbeat'
import { p2pNetwork } from '@/network/P2PNetwork'
import { startListening } from '@/network/startListening'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { addedChainServices } from '../blockchain'
import { hiveService } from '../blockchain/hive/HiveService'
import { startOperators } from '../network/Operators'
import { governance } from '../governance/Governance'
import express from 'express'

const { username, activeKey } = config.hive.operator
if (activeKey && !username) {
  throw new Error('Set both USERNAME and ACTIVE_KEY to run as operator')
}
if (activeKey) {
  logger.info('This node is running as operator by:', username)
} else if (username) {
  // Not an error, because some systems set USERNAME themselves
  logger.warning('No ACTIVE_KEY, so this node is not running as operator')
}

logger.info(`Treasury Hive account: ${config.hive.treasury}`)

// First, so the API tells what the node waits for
const app = express()
API(app)
startListening()
p2pNetwork.start(app)
startHeartbeat()

// With a treasury which is not safe for real funds, mainnet doesn't go on
await startOperators()

hiveService.onTransfer((transfer) => governance.addTransfer(transfer))

for (const chainService of Object.values(addedChainServices)) {
  addChainService(hiveService, chainService)
}

// After all the listeners, because every transfer comes only once
hiveService.start()
