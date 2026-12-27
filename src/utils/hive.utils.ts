import { Transaction } from 'hive-tx'
import { config, majority } from '@/core/config'
import { logger } from '@/utils/logger'
import { askMajority, callNode, nodeName } from '@/utils/rpc.utils'

/** Hive times are UTC without a time zone - throws on a bad one */
export const hiveTime = (timestamp: string) => {
  const time = Date.parse(timestamp + 'Z')
  if (Number.isNaN(time)) {
    throw new Error('bad time')
  }
  return time
}

/**
 * What the majority of the Hive nodes says - throws if there is no majority
 * @param pick Takes the needed fields from an answer, the nodes can differ in the others
 */
export const callMajority = <T>(
  method: string,
  params: any[],
  pick: (result: any) => T
) =>
  askMajority(config.hive.nodes, method, async (node, signal) =>
    pick(await callNode(node, method, params, { signal }))
  )

/** The sender doesn't have the resource credits for a transaction */
export class NoCreditsError extends Error {}

/** Send to three nodes, because one can accept it and never share it - throws if all fail */
export const broadcast = async ({ transaction }: Transaction) => {
  const nodes = config.hive.nodes.toSorted(() => Math.random() - 0.5)
  const send = (node: string) =>
    callNode(node, 'condenser_api.broadcast_transaction', [transaction]).catch(
      ({ message }) => {
        // The node has it already, so it was sent before
        if (!message.includes('Duplicate transaction check failed')) {
          logger.debug(`${nodeName(node)} refused a transaction:`, message)
          throw new Error(message)
        }
      }
    )
  await Promise.any(nodes.slice(0, 3).map(send)).catch(({ errors }) => {
    // Without the nodes, because the next time it asks others about the same problem
    const messages: string[] = errors.map((e: Error) => e.message)
    // Hive has only this text for it. One bad node alone must not hold up other payouts
    const refusals = messages.filter((m) => m.includes(' RC, needs '))
    if (refusals.length >= majority(messages)) {
      throw new NoCreditsError(refusals[0])
    }
    throw new Error([...new Set(messages)].sort().join(', '))
  })
}

/** Build a payout - the same bytes for everyone who gives the same start (ms) */
export const buildPayout = async (
  { to, amount, memo }: { to: string; amount: string; memo: string },
  start: number
) =>
  createTransaction(
    ['transfer', { from: config.hive.treasury, to, amount, memo }],
    start + config.hive.transaction.expirationMs,
    await findBlock(start)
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
const createTransaction = (operation: any, expiration: number, block: Block) =>
  new Transaction({
    transaction: {
      expiration: new Date(expiration).toISOString().slice(0, -5),
      extensions: [],
      operations: [operation],
      ref_block_num: block.number & 0xffff,
      ref_block_prefix: Buffer.from(block.id, 'hex').readUInt32LE(4),
      signatures: [],
    },
  })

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

/** All nodes search at once, so a silent or slow one delays nothing. The majority checks what each found */
const searchBlock = (target: number) =>
  Promise.any(
    config.hive.nodes.map(async (node) => {
      try {
        const block = await getBlock(await searchBlockNum(node, target))
        if (block.time <= target && block.nextTime > target) {
          return block
        }
        throw new Error(`block ${block.number} is not the last one`)
      } catch (e) {
        throw new Error(`${nodeName(node)}: ${(e as Error).message}`)
      }
    })
  ).catch(({ errors }) => {
    throw new Error(
      `Can't find the last Hive block until ${new Date(
        target
      ).toISOString()}. ${errors.map((e: Error) => e.message).join(', ')}`
    )
  })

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
