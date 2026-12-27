import axios from 'axios'
import { callRPC, config as configHiveTx, Transaction } from 'hive-tx'
import { hexToBytes } from '@noble/hashes/utils.js'
import { config, majority } from '@/core/config'
import { sleep } from '@/utils/time.utils'

// Here and not in HiveService, because Operators calls the nodes as soon as it is imported
configHiveTx.nodes = config.hive.nodes
configHiveTx.timeout = 5_000

/** Only the host, because the path of a node can have an API key */
export const nodeName = (node: string) => new URL(node).host

/** Hive times are UTC without a time zone - throws on a bad one */
export const hiveTime = (timestamp: string) => {
  const time = Date.parse(timestamp + 'Z')
  if (Number.isNaN(time)) {
    throw new Error('bad time')
  }
  return time
}

/** Ask one node, and once more if it doesn't answer - what it says can be wrong */
export const callNode = async (node: string, method: string, params: any[]) => {
  const request = () =>
    axios.post(
      node,
      { jsonrpc: '2.0', id: 1, method, params },
      { signal: AbortSignal.timeout(5_000), maxContentLength: 20_000_000 }
    )
  const { data } = await request()
    .catch(() => sleep(1_000).then(request))
    .catch((e) => {
      // Not the same error, because it has the whole URL
      throw new Error(axios.isCancel(e) ? 'no answer in 5 seconds' : e.message)
    })
  if (data?.result === undefined) {
    throw new Error(String(data?.error?.message ?? 'bad answer').slice(0, 300))
  }
  return data.result
}

/**
 * Ask all the nodes and return what the majority says as soon as it is known.
 * Use it for everything that decides what we sign - throws if there is no majority
 * @param pick Takes the needed fields from an answer, the nodes can differ in the others
 */
export const callMajority = <T>(
  method: string,
  params: any[],
  pick: (result: any) => T
) =>
  new Promise<T>((resolve, reject) => {
    const { nodes } = config.hive
    const votes: Map<string, number> = new Map()
    /** Returns what the node said, for the error below */
    const ask = async (node: string) => {
      const answer = pick(await callNode(node, method, params))
      const json = JSON.stringify(answer)
      const count = (votes.get(json) ?? 0) + 1
      votes.set(json, count)
      if (count === majority(nodes)) {
        resolve(answer)
      }
      return json.slice(0, 100)
    }
    const asked = nodes.map(
      async (node) =>
        `${nodeName(node)}: ${await ask(node).catch((e) => e.message)}`
    )
    // Does nothing if there was a majority
    Promise.all(asked).then((said) =>
      reject(
        new Error(
          `More than half of the Hive nodes must give the same answer to ${method}. ${said.join(
            ', '
          )}`
        )
      )
    )
  })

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
  const blockId = await callMajority(
    'condenser_api.get_block',
    [blockNum],
    (block) => block.block_id as string
  )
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
  const getTimestamp = async (blockNum: number) =>
    toBlockTime(await callRPC('condenser_api.get_block_header', [blockNum]))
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
  const isReached = await callMajority(
    'condenser_api.get_ops_in_block',
    [blockNum, true],
    // Every block has at least the reward of its producer
    (virtualOps) => virtualOps.length > 0
  )
  if (!isReached) {
    throw new Error(`The history of Hive nodes is behind block ${blockNum}`)
  }
}

const startOfMinute = (timestamp: number) => {
  const date = new Date(timestamp)
  date.setSeconds(0, 0)
  return date.getTime()
}

const toBlockTime = (header: any) => {
  if (!header?.timestamp) {
    throw new Error('block not found')
  }
  return hiveTime(header.timestamp)
}

const getBlockTimestamp = (blockNum: number) =>
  callMajority('condenser_api.get_block_header', [blockNum], toBlockTime)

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

const toAuthority = (authority: Authority): Authority => {
  const { account_auths, key_auths, weight_threshold } = authority
  return { account_auths, key_auths, weight_threshold }
}

/** Accounts which don't exist are not in the result */
export const getAccounts = (usernames: string[]) =>
  callMajority(
    'condenser_api.get_accounts',
    [usernames],
    (accounts: Account[]) =>
      // The balances and votes change all the time, so they are never equal
      accounts.map(
        (account): Account => ({
          name: account.name,
          owner: toAuthority(account.owner),
          active: toAuthority(account.active),
          posting: toAuthority(account.posting),
          memo_key: account.memo_key,
          last_account_update: account.last_account_update,
        })
      )
  )

/** Returns undefined if the account doesn't exist */
export const getAccount = async (username: string) => {
  const { treasury } = config.hive
  // The treasury exists, so without it the answer is wrong
  const accounts = await getAccounts([treasury, username])
  if (!accounts.some(({ name }) => name === treasury)) {
    throw new Error(`The Hive nodes don't know the treasury ${treasury}`)
  }
  return accounts.find(({ name }) => name === username)
}

export const getTreasury = async () => (await getAccount(config.hive.treasury))!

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
