import { PrivateKey } from 'hive-tx'
import { config } from '@/core/config'
import { logger } from '@/utils/logger'

/** Stop at once if the settings can't work */
export const checkSettings = () => {
  const { username, activeKey } = config.hive.operator
  if (activeKey) {
    checkOperator(activeKey, username)
    logger.info('This node is running as operator by:', username)
  } else {
    // Not an error, because everyone can run a node, and some systems set USERNAME
    logger.warning('No ACTIVE_KEY in .env, so this node only watches')
  }
  checkNodes('HIVE_NODES', config.hive.nodes)
  checkNodes('BASE_NODES', config.base.network.nodes)
}

const checkOperator = (activeKey: string, username?: string) => {
  if (!username) {
    throw new Error('Set both USERNAME and ACTIVE_KEY to run as operator')
  }
  try {
    PrivateKey.from(activeKey)
  } catch {
    // Without the reason, so no part of the key can get into the log
    throw new Error('ACTIVE_KEY in .env is not a private key')
  }
}

const checkNodes = (name: string, nodes: string[]) => {
  if (nodes.length < 3) {
    const problem = `${name} has less than 3 nodes, so a bad one can lie or stop us`
    if (!config.base.testing) throw new Error(problem)
    logger.warning(problem)
  }
}
