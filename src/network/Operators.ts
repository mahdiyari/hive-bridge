import { logger } from '../utils/logger'
import { config } from '@/core/config'
import { Account, getPublicActiveKeys, getTreasury } from '@/utils/hive.utils'

const operatorTimeout = config.network.operators.timeout
export let hiveMultisigThreshold = 1

class Operator {
  /** Timestamp inside the last heartbeat */
  lastHeartbeat = 0
  private readonly dateAdded = Date.now()

  constructor(public publicKey: string) {}

  status() {
    if (Date.now() - (this.lastHeartbeat || this.dateAdded) > operatorTimeout) {
      return 'NOT_CONNECTED'
    }
    return this.lastHeartbeat ? 'CONNECTED' : 'WAITING'
  }
}

/** By username */
export const operators: Map<string, Operator> = new Map()

export const getHiveSigners = () =>
  [...operators].map(([username, { publicKey }]): [string, string] => [
    username,
    publicKey,
  ])

/**
 * One key or account which can sign alone makes the other operators useless.
 * Even posting: it can update the account, which makes the open proposals outdated
 */
const checkAuthorities = (account: Account) => {
  const unsafe = (['owner', 'active', 'posting'] as const).filter((name) => {
    const { key_auths, account_auths, weight_threshold } = account[name]
    return [...key_auths, ...account_auths].some(
      ([, weight]) => weight >= weight_threshold
    )
  })
  if (unsafe.length === 0) {
    return
  }
  const message = `One signer is enough for the ${unsafe} authority of ${account.name}`
  if (!config.eth.testing) {
    throw new Error(`${message}, not safe to run`)
  }
  if (operators.size === 0) {
    logger.warning(`${message}, don't use real funds`)
  }
}

/** Throws if one key can't be read, so we never use a part of the operators */
const readKeys = async (usernames: string[]) => {
  const keys: Map<string, string> = new Map()
  for (const username of usernames) {
    const pubKeys = await getPublicActiveKeys(username)
    if (!pubKeys?.length) {
      logger.warning(`No public keys found for operator: ${username}`)
      continue
    }
    if (pubKeys.length > 1) {
      logger.warning(
        `Operator ${username} must have only one active key, using ${pubKeys[0]}`
      )
    }
    keys.set(username, pubKeys[0])
  }
  return keys
}

/** Update the operators and their keys from the active authority of the treasury */
const updateOperators = async () => {
  try {
    const treasury = await getTreasury()
    checkAuthorities(treasury)
    const { account_auths, weight_threshold } = treasury.active
    const keys = await readKeys(account_auths.map(([name]) => name))
    for (const username of operators.keys()) {
      if (!keys.has(username)) {
        logger.info(`Operator removed from the treasury account: ${username}`)
        operators.delete(username)
      }
    }
    for (const [username, publicKey] of keys) {
      const op = operators.get(username)
      if (!op) {
        logger.info(`Operator added to the treasury account: ${username}`)
        operators.set(username, new Operator(publicKey))
      } else if (op.publicKey !== publicKey) {
        logger.warning(
          `Operator ${username} changed their active key! Must update the contracts.`
        )
        op.publicKey = publicKey
      }
    }
    if (weight_threshold !== hiveMultisigThreshold) {
      logger.info(`hiveMultisigThreshold=${weight_threshold}`)
      hiveMultisigThreshold = weight_threshold
    }
  } catch (error) {
    logger.error('Error updating operators:', error)
  }
}

// Update operators list periodically
updateOperators()
setInterval(updateOperators, config.network.operators.updateInterval)
