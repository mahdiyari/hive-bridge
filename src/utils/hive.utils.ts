import axios from 'axios'
import { Transaction } from 'hive-tx'
import { hexToBytes } from '@noble/hashes/utils.js'
import { config, majority } from '@/core/config'
import { sleep } from '@/utils/time.utils'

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

/** Send to three nodes, because one can accept it and never share it - throws if all fail */
export const broadcast = async ({ transaction }: Transaction) => {
  const nodes = config.hive.nodes.toSorted(() => Math.random() - 0.5)
  const send = (node: string) =>
    callNode(node, 'condenser_api.broadcast_transaction', [transaction]).catch(
      ({ message }) => {
        // The node has it already, so it was sent before
        if (!message.includes('Duplicate transaction check failed')) {
          throw new Error(`${nodeName(node)}: ${message}`)
        }
      }
    )
  await Promise.any(nodes.slice(0, 3).map(send)).catch(({ errors }) => {
    throw new Error(errors.map((e: Error) => e.message).join(', '))
  })
}

/** Build a payout - the same bytes for everyone who gives the same timestamp */
export const buildHiveTransfer = async (
  from: string,
  to: string,
  amount: string,
  memo: string,
  timestamp: number
) =>
  createTransaction(
    ['transfer', { from, to, amount, memo }],
    timestamp + config.hive.transaction.expirationMs,
    await findBlock(timestamp)
  )

/** The block of the proposal decides the time, so all operators build the same bytes */
export const buildAccountUpdate = async (
  treasury: string,
  activeAuths: any,
  memoKey: string,
  blockNum: number
) => {
  const block = await getBlock(blockNum)
  const body = {
    account: treasury,
    active: activeAuths,
    json_metadata: '',
    memo_key: memoKey,
  }
  return createTransaction(
    ['account_update', body],
    block.time + 86_400_000,
    block
  )
}

/** The transaction refers to a block, which must be the same for all operators */
const createTransaction = (
  operation: any,
  expiration: number,
  block: Block
) => {
  const { buffer } = hexToBytes(block.id).slice(4, 8)
  return new Transaction({
    transaction: {
      expiration: new Date(expiration).toISOString().slice(0, -5),
      extensions: [],
      operations: [operation],
      ref_block_num: block.number & 0xffff,
      ref_block_prefix: new Uint32Array(buffer)[0],
      signatures: [],
    },
  })
}

const toHeader = (header: any) => {
  if (!header?.timestamp) {
    throw new Error('block not found')
  }
  const { timestamp, previous } = header
  return { time: hiveTime(timestamp), previous: previous as string }
}

/** Only the headers, a whole block is big. The next one has the id of this one */
const getBlock = async (number: number) => {
  const [header, next] = await Promise.all(
    [number, number + 1].map((n) =>
      callMajority('condenser_api.get_block_header', [n], toHeader)
    )
  )
  return { number, id: next.previous, time: header.time, nextTime: next.time }
}

type Block = Awaited<ReturnType<typeof getBlock>>

/** By the start of the minute, because many burns can be in the same one */
const blocks: Map<number, Promise<Block>> = new Map()
setInterval(() => blocks.clear(), 120_000).unref()

/** The last block until the start of the minute */
const findBlock = (timestamp: number) => {
  const target = timestamp - (timestamp % 60_000)
  let block = blocks.get(target)
  if (!block) {
    block = searchBlock(target)
    blocks.set(target, block)
    block.catch(() => blocks.delete(target))
  }
  return block
}

/** One node is enough for the search, because the majority checks what it found */
const searchBlock = async (target: number) => {
  const errors: string[] = []
  for (const node of config.hive.nodes) {
    try {
      const block = await getBlock(await searchBlockNum(node, target))
      if (block.time <= target && block.nextTime > target) {
        return block
      }
      throw new Error(`block ${block.number} is not the last one`)
    } catch (e) {
      errors.push(`${nodeName(node)}: ${(e as Error).message}`)
    }
  }
  throw new Error(
    `Can't find the last Hive block until ${new Date(
      target
    ).toISOString()}. ${errors.join(', ')}`
  )
}

/** Binary search between the last irreversible block and one before the target */
const searchBlockNum = async (node: string, target: number) => {
  const getTime = async (blockNum: number) =>
    toHeader(await callNode(node, 'condenser_api.get_block_header', [blockNum]))
      .time
  const { last_irreversible_block_num } = await callNode(
    node,
    'condenser_api.get_dynamic_global_properties',
    []
  )
  let high: number = last_irreversible_block_num
  const distance = Math.max(0, (await getTime(high)) - target)
  // Blocks are at least 3 seconds apart, so this one can't be after the target
  let low = high - Math.ceil(distance / 3000)
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if ((await getTime(middle)) <= target) {
      low = middle
    } else {
      high = middle
    }
  }
  return low
}

/**
 * The account history comes from another service than the blocks and can be behind.
 * Throws unless the majority has the history until the timestamp
 */
export const checkHistoryReached = async (timestamp: number) => {
  const { number } = await findBlock(timestamp)
  const isReached = await callMajority(
    'condenser_api.get_ops_in_block',
    [number, true],
    // Every block has at least the reward of its producer
    (virtualOps) => virtualOps.length > 0
  )
  if (!isReached) {
    throw new Error(`The history of Hive nodes is behind block ${number}`)
  }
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
