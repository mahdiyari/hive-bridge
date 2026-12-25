import { logger } from '../utils/logger'
import { config } from '@/core/config'
import { getAccount, getPublicActiveKeys } from '@/utils/hive.utils'

const TREASURY = config.hive.treasury
const operatorTimeout = config.network.operators.timeout
export let hiveMultisigThreshold = 1

class Operator {
  username: string
  lastSeen: number = 0
  /** Timestamp inside the last heartbeat */
  lastHeartbeat = 0
  // The operator must have one active key on their account
  publicKey: string
  private dateAdded = Date.now()

  constructor(username: string, publicKey: string) {
    this.username = username
    this.publicKey = publicKey
  }
  updateLastSeen() {
    this.lastSeen = Date.now()
  }
  status() {
    if (this.lastSeen === 0 && Date.now() - this.dateAdded > operatorTimeout) {
      return 'NOT_CONNECTED'
    } else if (this.lastSeen === 0) {
      return 'WAITING'
    } else if (Date.now() - this.lastSeen > operatorTimeout) {
      return 'NOT_CONNECTED'
    }
    return 'CONNECTED'
  }
}

export const operators: Map<string, Operator> = new Map()

export const getHiveSigners = () =>
  [...operators.values()].map(({ username, publicKey }): [string, string] => [
    username,
    publicKey,
  ])

/**
 * Update the operators list from the treasury account's active authority
 * Fetches the current operators and their public keys from the Hive blockchain
 */
const updateOperators = async () => {
  try {
    const res = await getAccount(TREASURY)
    if (!res?.active) {
      logger.error('Failed to fetch treasury account data')
      return
    }
    // One key or account which can sign alone makes the other operators useless.
    // Even posting: it can update the account, which makes the open proposals outdated
    const unsafe = (['owner', 'active', 'posting'] as const).filter((name) => {
      const { key_auths, account_auths, weight_threshold } = res[name]
      return [...key_auths, ...account_auths].some(
        ([, weight]) => weight >= weight_threshold
      )
    })
    if (unsafe.length > 0) {
      const message = `One signer is enough for the ${unsafe} authority of ${TREASURY}`
      if (!config.eth.testing) {
        throw new Error(`${message}, not safe to run`)
      }
      if (operators.size === 0) {
        logger.warning(`${message}, don't use real funds`)
      }
    }
    const newThreshold = Number(res.active.weight_threshold)
    // Read everything first, so an error can't leave us with a part of the operators
    const newOps: Map<string, string> = new Map()
    for (const [username] of res.active.account_auths) {
      const pubKeys = await getPublicActiveKeys(username)
      if (!pubKeys || pubKeys.length === 0) {
        logger.warning(`No public keys found for operator: ${username}`)
        continue
      }
      if (pubKeys.length > 1) {
        logger.warning(
          `Operator ${username} must have only one active key, using ${pubKeys[0]}`
        )
      }
      newOps.set(username, pubKeys[0])
    }
    for (const username of operators.keys()) {
      if (!newOps.has(username)) {
        logger.info(`Operator removed from the treasury account: ${username}`)
        operators.delete(username)
      }
    }
    for (const [username, publicKey] of newOps) {
      const op = operators.get(username)
      if (!op) {
        logger.info(`Operator added to the treasury account: ${username}`)
        operators.set(username, new Operator(username, publicKey))
      } else if (op.publicKey !== publicKey) {
        logger.warning(
          `Operator ${username} changed their active key! Must update the contracts.`
        )
        op.publicKey = publicKey
      }
    }
    if (newThreshold !== hiveMultisigThreshold) {
      logger.info(`hiveMultisigThreshold=${newThreshold}`)
      hiveMultisigThreshold = newThreshold
    }
  } catch (error) {
    logger.error('Error updating operators:', error)
  }
}

// Update operators list periodically
updateOperators()
setInterval(() => {
  updateOperators()
}, config.network.operators.updateInterval)
