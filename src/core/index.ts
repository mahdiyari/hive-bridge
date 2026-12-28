import { addChainService } from '@/core/addChainService'
import { sleep } from '@/utils/time.utils'
import { API } from '@/network/API'
import { startHeartbeat } from '@/network/heartbeat'
import { p2pNetwork } from '@/network/P2PNetwork'
import { startListening } from '@/network/startListening'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { addedChainServices } from '../blockchain'
import { hiveService } from '../blockchain/hive/HiveService'
import { operators } from '../network/Operators'
import { governance } from '../governance/Governance'
import express from 'express'

const TREASURY = config.hive.treasury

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

logger.info(`Treasury Hive account: ${TREASURY}`)

const app = express()
API(app)
startListening()
p2pNetwork.start(app)
startHeartbeat()
// Wait for p2p network
await sleep(5000)
// Wait for operators list to propogate
while (operators.size === 0) {
  await sleep(100)
}

hiveService.onTransfer((transfer) => governance.addTransfer(transfer))

for (const chainService of Object.values(addedChainServices)) {
  addChainService(hiveService, chainService)
}

// Start hive service afterwards to not miss any transfers
hiveService.start()
