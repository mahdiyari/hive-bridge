import { logger, warnOnce } from '@/utils/logger'
import { config } from '@/core/config'
import { Account, getAccounts, getTreasury } from '@/utils/hive.utils'
import { sleep } from '@/utils/time.utils'

const { testing } = config.base
const operatorTimeout = config.network.operators.timeout
/** Infinity until it is known, like the ones of the contracts */
export let hiveMultisigThreshold = Infinity
/** Last time when the operators were read and the treasury was safe */
export let operatorsReadAt = 0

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

/** What must change on the treasury before it is safe for real funds */
const findWeaknesses = (treasury: Account) => {
  // One key or account which can sign alone makes the other operators useless.
  // Even posting: it can update the account, which makes the open proposals outdated
  const weaknesses = (['owner', 'active', 'posting'] as const)
    .filter((name) => {
      const { key_auths, account_auths, weight_threshold } = treasury[name]
      return (
        weight_threshold === 0 ||
        [...key_auths, ...account_auths].some(
          ([, weight]) => weight >= weight_threshold
        )
      )
    })
    .map((name) => `the ${name} authority must need at least two signers`)
  // We count the operators who signed, but Hive adds up the weights, also of keys
  const { key_auths, account_auths } = treasury.active
  if (key_auths.length > 0 || account_auths.some(([, w]) => w !== 1)) {
    weaknesses.push('the active authority must have only accounts of weight 1')
  }
  return weaknesses.join(', ')
}

/** For the treasury and the contracts. Only a warning, because the operators decide it */
export const checkThreshold = (
  place: string,
  threshold: number,
  signers: number
) => {
  // Otherwise half of them can act alone, or one lost key blocks everything
  if (threshold <= signers / 2 || threshold >= signers) {
    warnOnce(
      `${threshold} of ${signers} signers are enough for ${place}. It should be more than half of them, but not all`
    )
  }
}

/** Votes change only the active authority. The others can replace it or stop the votes */
const checkOutsiders = ({ name, owner, active, posting }: Account) => {
  const signers = active.account_auths.map(([signer]) => signer)
  const others = [...owner.account_auths, ...posting.account_auths]
    .map(([signer]) => signer)
    .filter((signer) => !signers.includes(signer))
  if (others.length > 0) {
    const names = [...new Set(others)].join(', ')
    warnOnce(
      `${names} can still change ${name} by its owner or posting authority, but is not an operator. Remove them by hand`
    )
  }
}

/** One request for all, so an error can't leave us with a part of the operators */
const readKeys = async (usernames: string[]) => {
  const keys: Map<string, string> = new Map()
  const accounts = await getAccounts(usernames)
  // An account can't be deleted on Hive, so the answer is wrong
  const missing = usernames.filter(
    (username) => !accounts.some(({ name }) => name === username)
  )
  if (missing.length > 0) {
    throw new Error(`The Hive nodes don't know ${missing.join(', ')}`)
  }
  for (const { name, active } of accounts) {
    const { key_auths, account_auths, weight_threshold } = active
    // Another key can't sign for the operator
    const key = key_auths.find(([, weight]) => weight >= weight_threshold)?.[0]
    if (
      !key ||
      // Hive gives up on a payout after looking at 125 accounts, also these
      key_auths.length + account_auths.length > 1 ||
      // Hive counts one signature for both
      [...keys.values()].includes(key)
    ) {
      logger.warning(
        `The active authority of operator ${name} must be one key which no other operator has. Until then we use ${
          key ?? 'none of the keys, so the operator does not count'
        }`
      )
    }
    if (key) {
      keys.set(name, key)
    }
  }
  return keys
}

/** Update the operators and their keys from the active authority of the treasury */
const updateOperators = async () => {
  try {
    const treasury = await getTreasury()
    const weaknesses = findWeaknesses(treasury)
    const starting = operators.size === 0
    if (weaknesses && (starting || !testing)) {
      const message = `${treasury.name} is not safe for real funds: ${weaknesses}`
      if (starting && !testing) {
        throw new Error(
          `${message}. The node waits until this is fixed on Hive`
        )
      }
      // A running node must follow the changes, because Hive does it too
      logger.error(message)
    }
    checkOutsiders(treasury)
    const { account_auths, weight_threshold } = treasury.active
    checkThreshold('the treasury', weight_threshold, account_auths.length)
    const keys = await readKeys(account_auths.map(([name]) => name))
    for (const username of operators.keys()) {
      if (!keys.has(username)) {
        logger.info(`${username} is not an operator anymore`)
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
          `Operator ${username} changed their active key! The contracts still have the old one, replace it with the proposal add-signer`
        )
        op.publicKey = publicKey
      }
    }
    if (weight_threshold !== hiveMultisigThreshold) {
      logger.info(`hiveMultisigThreshold=${weight_threshold}`)
      hiveMultisigThreshold = weight_threshold
    }
    if (testing || !weaknesses) {
      operatorsReadAt = Date.now()
    }
  } catch (error) {
    logger.error('Failed to update the operators (will retry):', error)
  } finally {
    // After this one, otherwise a slow update can bring back removed operators
    setTimeout(updateOperators, config.network.operators.updateInterval)
  }
}

/** Follow the operators on Hive. Resolves once they are known */
export const startOperators = async () => {
  updateOperators()
  while (operators.size === 0) {
    await sleep(100)
  }
}
