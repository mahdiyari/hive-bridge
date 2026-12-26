import {
  callRPC,
  callWithQuorum,
  config as configHiveTx,
  Transaction,
} from 'hive-tx'
import { hexToBytes } from '@noble/hashes/utils.js'
import { config, majority } from '@/core/config'

// Here and not in HiveService, because Operators calls the nodes as soon as it is imported
configHiveTx.nodes = config.hive.nodes
// Every quorum call waits for its slowest node
configHiveTx.timeout = 5_000

/** Use it for everything that decides what we sign - throws if there is no majority */
export const callMajority = (method: string, params: any[]) =>
  callWithQuorum(method, params, majority(config.hive.nodes))

/** callRPC leaves a node only on network errors, not when the node is stuck in the past */
export const changeHiveNode = () => {
  configHiveTx.nodes.push(configHiveTx.nodes.shift()!)
}

/**
 * Build a deterministic Hive transaction based on timestamp
 * @returns Transaction object ready to be signed and broadcast
 */
export const buildHiveTransfer = async (
  from: string,
  to: string,
  amount: string,
  memo: string,
  timestamp: number
) => {
  const ops = [
    [
      'transfer',
      {
        from,
        to,
        amount,
        memo,
      },
    ],
  ]
  const trx = await createTransaction(
    ops,
    config.hive.transaction.expirationMs,
    timestamp
  )
  return new Transaction({ transaction: trx })
}

/**
 * All times are in ms
 */
const createTransaction = async (
  operations: any[],
  exp: number,
  timestamp: number,
  blockNumber?: number
) => {
  const blockNum = blockNumber || (await getBlockNumFromTimestamp(timestamp))
  const block = await callMajority('condenser_api.get_block', [blockNum])
  const blockId = block.block_id
  const refBlockNum = blockNum & 0xffff
  const uintArray = hexToBytes(blockId)
  const refBlockPrefix = Number(
    new Uint32Array(uintArray.buffer, uintArray.byteOffset + 4, 1)[0]
  )
  const expiration = new Date(timestamp + exp).toISOString().slice(0, -5)
  return {
    expiration,
    extensions: [],
    operations,
    ref_block_num: refBlockNum,
    ref_block_prefix: refBlockPrefix,
    signatures: [],
  }
}

const cache: Map<number, number> = new Map()
setInterval(() => {
  cache.clear()
}, 120_000).unref()

/**
 * Find/estimate the highest block_num where its timestamp <= targetTimestamp
 * @param timestamp - targetTimestamp - Unix timestamp in milliseconds
 * @returns Estimated block number
 */
const getBlockNumFromTimestamp = async (timestamp: number) => {
  const node = configHiveTx.nodes[0]
  try {
    return await searchBlockNum(timestamp)
  } catch (e) {
    // Searches which fail together must not bring us back to the same node
    if (configHiveTx.nodes[0] === node) {
      changeHiveNode()
    }
    throw e
  }
}

const searchBlockNum = async (timestamp: number) => {
  // Round the timestamp to the start of minute for determinism
  const targetTimestamp = startOfMinute(timestamp)
  let cached = cache.get(targetTimestamp)
  if (cached) {
    return cached
  }

  // One node is enough for the search, the result is checked at the end
  const getTimestamp = (blockNum: number) =>
    getBlockTimestamp(blockNum, callRPC)
  // Use last_irreversible_block as reference
  const headBlock = await getLIB()
  let estimatedBlockNum = headBlock
  let foundTimestamp = await getTimestamp(estimatedBlockNum)

  let countFirstEstimation = 0
  // First find a block in a 15 seconds range OR estimate 5 times max
  while (
    countFirstEstimation < 5 &&
    Math.abs(foundTimestamp - targetTimestamp) >= 15_000
  ) {
    // Estimate block_num based on headblock
    const delta = foundTimestamp - targetTimestamp
    estimatedBlockNum = estimatedBlockNum - Math.round(delta / 3000)
    // Don't overshoot
    if (estimatedBlockNum > headBlock) {
      estimatedBlockNum = headBlock
    }
    foundTimestamp = await getTimestamp(estimatedBlockNum)
    countFirstEstimation++
  }
  let i = 0
  // At this point we should be close so walk one by one
  // First make sure estimation is lower than the target
  while (foundTimestamp > targetTimestamp) {
    // Safety throw
    if (i > 50) {
      throw new Error(
        `Error in estimating block number from timestamp1. Got:${foundTimestamp}, Target:${targetTimestamp}`
      )
    }
    i++
    estimatedBlockNum--
    foundTimestamp = await getTimestamp(estimatedBlockNum)
  }

  let lastCloseEstimate = 0
  // Now walk forward until we go above the target
  // Find the highest block_num which has timestamp <= targetTimestamp
  while (foundTimestamp <= targetTimestamp) {
    // Safety throw
    if (i > 70) {
      throw new Error(
        `Error in estimating block number from timestamp2. Got:${foundTimestamp}, Target:${targetTimestamp}`
      )
    }
    i++
    lastCloseEstimate = estimatedBlockNum
    estimatedBlockNum++
    if (estimatedBlockNum > headBlock) {
      // Make sure we don't overshoot
      estimatedBlockNum = headBlock
      break
    }
    foundTimestamp = await getTimestamp(estimatedBlockNum)
  }

  // All operators must find the same block, even if the node of one is behind or bad
  const [timestampOfBlock, timestampOfNext] = await Promise.all([
    getBlockTimestamp(lastCloseEstimate),
    getBlockTimestamp(lastCloseEstimate + 1),
  ])
  if (
    timestampOfBlock > targetTimestamp ||
    timestampOfNext <= targetTimestamp
  ) {
    throw new Error(
      `Block ${lastCloseEstimate} is not the last one before ${targetTimestamp}`
    )
  }

  cache.set(targetTimestamp, lastCloseEstimate)
  return lastCloseEstimate
}

/**
 * The account history comes from another service than the blocks and can be behind.
 * Throws unless the majority has the history until the timestamp
 */
export const checkHistoryReached = async (timestamp: number) => {
  const blockNum = await getBlockNumFromTimestamp(timestamp)
  const virtualOps = await callMajority('condenser_api.get_ops_in_block', [
    blockNum,
    true,
  ])
  // Every block has at least the reward of its producer
  if (virtualOps.length === 0) {
    throw new Error(`The history of Hive nodes is behind block ${blockNum}`)
  }
}

const startOfMinute = (timestamp: number) => {
  const date = new Date(timestamp)
  date.setSeconds(0, 0)
  return date.getTime()
}

export const getBlockTimestamp = async (
  blockNum: number,
  call: typeof callMajority = callMajority
) => {
  const res = await call('condenser_api.get_block_header', [blockNum])
  if (!res?.timestamp) {
    throw new Error(`Block ${blockNum} not found`)
  }
  return new Date(res.timestamp + '.000Z').getTime()
}

const getLIB = async () => {
  const res = await callRPC('condenser_api.get_dynamic_global_properties')
  return res.last_irreversible_block_num as number
}

/** Hive nodes return an error instead of nothing for a longer name */
export const isHiveUsername = (username: string) =>
  /^[a-z0-9.-]{3,16}$/.test(username)

interface Authority {
  account_auths: [string, number][]
  key_auths: [string, number][]
  weight_threshold: number
}

export interface Account {
  owner: Authority
  active: Authority
  posting: Authority
  memo_key: string
  name: string
  last_account_update: string
}

/** Accounts which don't exist are not in the result */
export const getAccounts = (usernames: string[]): Promise<Account[]> =>
  callMajority('condenser_api.get_accounts', [usernames])

/** Returns undefined if the account doesn't exist */
export const getAccount = async (username: string) =>
  (await getAccounts([username])).at(0)

export const getTreasury = async () => {
  const { treasury } = config.hive
  const account = await getAccount(treasury)
  if (!account) {
    throw new Error(`The Hive nodes don't know the treasury ${treasury}`)
  }
  return account
}

/** Returns undefined if the account doesn't exist */
export const getPublicActiveKeys = async (username: string) =>
  (await getAccount(username))?.active.key_auths.map(([key]) => key)

export const buildAccountUpdate = async (
  treasury: string,
  activeAuths: any,
  memoKey: string,
  blockNum: number
) => {
  const ops = [
    [
      'account_update',
      {
        account: treasury,
        active: activeAuths,
        json_metadata: '',
        memo_key: memoKey,
      },
    ],
  ]
  const timestamp = await getBlockTimestamp(blockNum)
  const trx = await createTransaction(ops, 86_400_000, timestamp, blockNum)
  return new Transaction({ transaction: trx })
}
