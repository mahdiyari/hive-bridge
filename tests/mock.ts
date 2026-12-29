import http from 'node:http'
import { createHash } from 'node:crypto'
import { AddressInfo } from 'node:net'
import { ethers } from 'ethers'
import { PrivateKey, Signature, Transaction } from 'hive-tx'
import { wrappedHive } from '@/blockchain/base/contract'
import { config } from '@/core/config'
import { ChainSymbolKey, ProposalKey } from '@/types/governance.types'
import { TransferBody } from '@/types/hive.types'

/** Local stand-ins for Hive and Base RPC nodes - tests never reach the internet */

// The config has none until the new contracts are deployed
Object.assign(config.base.sepolia.contract, {
  hive: '0xc27F641264023eEBfE100F43A6BDA1B5546d8cd2',
  hiveGenesis: 1,
  hbd: '0x88A8BFef536594416dE82A75e6E9be7c27dF39d8',
  hbdGenesis: 1,
})

type Handler = (method: string, params: any) => any

// Not affected by speedUp()
const realSetTimeout = globalThis.setTimeout
export const wait = (ms: number) => new Promise((r) => realSetTimeout(r, ms))
export const sha = (s: string) => createHash('sha256').update(s).digest('hex')
export const keyOf = (name: string) => PrivateKey.fromSeed(`key-${name}`)
export const publicKeyOf = (name: string) =>
  keyOf(name).createPublic().toString()
/** The same key on Base */
export const baseKeyOf = (name: string) =>
  new ethers.SigningKey(keyOf(name).key)
export const addressOf = (name: string) =>
  ethers.computeAddress(baseKeyOf(name))

/** Poll until the condition is true and return it, or fail */
export const until = async (what: string, check: () => any, ms = 10_000) => {
  const end = Date.now() + ms
  while (true) {
    const result = await check()
    if (result) return result
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`)
    await wait(20)
  }
}

/** Throw it from a handler to answer with HTTP 502 instead of a JSON-RPC error */
export const badGateway = new Error('502')

export const serve = (handler: Handler) =>
  new Promise<string>((resolve) => {
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (d) => (body += d))
      req.on('end', async () => {
        const { id, method, params } = JSON.parse(body)
        const reply: any = { jsonrpc: '2.0', id }
        try {
          reply.result = await handler(method, params)
        } catch (e: any) {
          if (e === badGateway) {
            res.statusCode = 502
            return res.end('<html>')
          }
          reply.error = { code: -32003, message: e.message }
        }
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(reply))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    })
  })

// ---- Base: block n has the timestamp genesisTime + 12n
export const txHash = (n: string | number) => '0x' + sha(`tx-${n}`)
const USER = '0x' + '11'.repeat(20)

export interface Burn {
  block: number
  tx: string
  index: number
  amount: bigint
  /** null = bytes which are not valid UTF-8 */
  username: string | null
  /** The one for HIVE by default */
  contract?: string
}

/** A claimed deposit */
interface Claim {
  block: number
  trxId: string
  opInTrx: number
  contract?: string
}

export class BaseMock {
  finalized = 10_000
  // Burns are an hour old, so there is room for many new blocks
  genesisTime = Math.floor(Date.now() / 1000) - 12 * 10_000 - 3600
  /** What the nodes say about the finalized block */
  finalizedTime = Math.floor(Date.now() / 1000) - 900
  burns: Burn[] = []
  claims: Claim[] = []
  /** Answers of the view functions of the contract */
  views: Record<string, any> = {
    multisigThreshold: 2,
    paused: false,
  }
  signers: [string, string][] = []
  /** Every requested eth_getLogs range */
  ranges: [number, number][] = []
  /** Public nodes return an error for more */
  maxLogs = 10_000
  maxRange = 1000

  handler: Handler = (method, params) => {
    switch (method) {
      case 'eth_getBlockByNumber':
        if (params[0] !== 'finalized') break
        return {
          number: ethers.toQuantity(this.finalized),
          timestamp: ethers.toQuantity(this.finalizedTime),
        }
      case 'eth_call': {
        const fn = wrappedHive.getFunction(params[0].data.slice(0, 10))!
        if (fn.name === 'DOMAIN_SEPARATOR') {
          return this.getDomain(params[0].to)
        }
        // A view with arguments is written as name:argument:argument
        const args = wrappedHive.decodeFunctionData(fn, params[0].data)
        const key = [fn.name, ...args].join(':')
        const value =
          fn.name === 'getAllSigners' ? this.signers : this.views[key] ?? 0
        return wrappedHive.encodeFunctionResult(fn, [value])
      }
      case 'eth_getLogs': {
        const { address, topics } = params[0]
        const from = Number(params[0].fromBlock)
        const to = Number(params[0].toBlock)
        // Without an address it is about everything in the block
        if (!address) return [this.log({ ...OTHER, block: from })]
        this.ranges.push([from, to])
        if (to > this.finalized + 80) {
          throw new Error('block range extends beyond current head block')
        }
        if (to - from >= this.maxRange) throw new Error('block range too large')
        const logs = this.getLogs(from, to).filter(
          (log) => log.address === address && topics[0].includes(log.topics[0])
        )
        if (logs.length > this.maxLogs) {
          throw new Error(`query exceeds max results ${this.maxLogs}`)
        }
        return logs
      }
      case 'eth_getBlockReceipts': {
        const block = Number(params[0])
        const logs = this.getLogs(block, block)
        // Everything else in the block, and nodes write addresses in small letters
        const other = [
          { ...this.log(OTHER), address: USER },
          { ...this.log(OTHER), topics: [ethers.id('Transfer')] },
        ]
        return [{ logs: other }, { logs }].map(({ logs }) => ({
          logs: logs.map((l) => ({ ...l, address: l.address.toLowerCase() })),
        }))
      }
    }
    throw new Error(`unsupported ${method} ${params}`)
  }

  private getDomain(verifyingContract: string) {
    const { chainId, contract } = config.base.sepolia
    const token = verifyingContract === contract.hbd ? 'HBD' : 'HIVE'
    const name = `Wrapped ${token}`
    return ethers.TypedDataEncoder.hashDomain({
      name,
      version: '1',
      chainId,
      verifyingContract,
    })
  }

  private getLogs(from: number, to: number) {
    const isInside = ({ block }: Burn | Claim) => block >= from && block <= to
    const claims = this.claims
      .filter(isInside)
      .map(({ trxId, opInTrx, ...at }) => ({
        // Everything else is like in a burn
        ...this.log({ ...OTHER, ...at }),
        ...wrappedHive.encodeEventLog('Wrap', [USER, 1n, trxId, opInTrx]),
      }))
    return [
      ...this.burns.filter(isInside).map((burn) => this.log(burn)),
      ...claims,
    ]
  }

  log({ block, tx, index, amount, username, contract }: Burn) {
    const { data, topics } = encodeBurn(amount, username)
    return {
      address: contract ?? config.base.sepolia.contract.hive,
      topics,
      data,
      blockNumber: ethers.toQuantity(block),
      blockTimestamp: ethers.toQuantity(this.genesisTime + 12 * block),
      transactionHash: tx,
      logIndex: ethers.toQuantity(index),
    }
  }
}

const OTHER: Burn = {
  block: 1,
  tx: txHash(0),
  index: 0,
  amount: 1n,
  username: 'x',
}

const encodeBurn = (amount: bigint, username: string | null) => {
  const values = [USER, amount, username ?? 'abc']
  const { data, topics } = wrappedHive.encodeEventLog('Unwrap', values)
  return {
    topics,
    data: username === null ? data.replace('616263', 'ff6263') : data,
  }
}

/** What hived answers without enough resource credits, from its rc_utility.cpp */
export const noCredits = (credits: number) =>
  `Account: bridge4 has ${credits} RC, needs 147700524 RC. Please wait to transact or power up HIVE.`

// ---- Hive: block n has the timestamp 3n seconds
const HALF_N = ethers.N / 2n
const isoTime = (ms: number) => new Date(ms).toISOString().slice(0, -5)

/** Members are names with their weight. Keys are the ones of publicKeyOf() */
export const authority = (
  threshold: number,
  accounts: Record<string, number>,
  keys: Record<string, number> = {}
) => ({
  weight_threshold: threshold,
  account_auths: Object.entries(accounts),
  key_auths: Object.entries(keys).map(([name, w]): [string, number] => [
    publicKeyOf(name),
    w,
  ]),
})

export class HiveMock {
  private static count = 0
  accounts: Record<string, any> = {}
  /** Treasury account history, which starts with the creation of the account */
  history: [number, any][] = [
    [
      0,
      {
        op: ['account_create', { new_account_name: 'bridge4' }],
        block: 1,
        trx_id: sha('creation').slice(0, 40),
        op_in_trx: 0,
        timestamp: isoTime(3000),
      },
    ],
  ]
  transactions: Record<string, any> = {}
  /** Every broadcast attempt */
  broadcasts: string[] = []
  historyLagBlocks = 0
  /** Moves the head block away from the real time */
  headOffsetMs = 0

  constructor(operators: string[], threshold: number, users: string[] = []) {
    for (const name of [...operators, ...users]) this.addAccount(name)
    this.addAccount('bridge4')
    const members = Object.fromEntries(operators.map((name) => [name, 1]))
    this.accounts.bridge4.active = authority(threshold, members)
  }

  addAccount(name: string) {
    this.accounts[name] = {
      name,
      memo_key: publicKeyOf(name),
      owner: authority(1, {}, { [name]: 1 }),
      active: authority(1, {}, { [name]: 1 }),
      posting: authority(1, {}, { [name]: 1 }),
      last_account_update: '2020-01-01T00:00:00',
    }
  }

  get headBlock() {
    return Math.floor((Date.now() + this.headOffsetMs) / 3000)
  }

  /** Add a transfer to the treasury history */
  transfer(
    from: string,
    amount: string,
    memo: string,
    { agoMs = 0, to = 'bridge4' } = {}
  ) {
    const [lastId, last] = this.history.at(-1)!
    const id = lastId + 1
    // A node shows all the items of a block at once, so a later one is in another block
    const block = Math.max(
      Math.floor((Date.now() + this.headOffsetMs - agoMs) / 3000),
      last.block + 1
    )
    this.history.push([
      id,
      {
        op: ['transfer', { from, to, memo, amount }],
        block,
        trx_id: sha(`hive-${HiveMock.count++}`).slice(0, 40),
        op_in_trx: 0,
        timestamp: isoTime(block * 3000),
        virtual_op: false,
        trx_in_block: 0,
      },
    ])
    return block
  }

  /** Same rules as hived: duplicate, expiration, canonical signatures, authority */
  broadcast(trx: any) {
    const { digest, txId } = new Transaction({
      transaction: { ...trx },
    }).digest()
    this.broadcasts.push(txId)
    if (this.transactions[txId])
      throw new Error('Duplicate transaction check failed')
    const now = Date.now() + this.headOffsetMs
    if (new Date(trx.expiration + 'Z').getTime() <= now) {
      throw new Error('transaction expiration exception')
    }
    const keys = trx.signatures.map((s: string) => {
      if (BigInt('0x' + s.slice(66)) > HALF_N)
        throw new Error('signature is not canonical')
      return Signature.from(s).getPublicKey(digest).toString()
    })
    if (new Set(keys).size < keys.length)
      throw new Error('Duplicate signature detected')
    const treasury = this.accounts.bridge4
    const weight = treasury.active.account_auths.filter(([name]: any) =>
      keys.includes(this.accounts[name].active.key_auths[0][0])
    ).length
    if (weight < treasury.active.weight_threshold) {
      throw new Error('Missing Active Authority bridge4')
    }
    this.transactions[txId] = trx
    const [type, body] = trx.operations[0]
    if (type === 'account_update') {
      treasury.active = structuredClone(body.active)
      // The time of the previous block, like hived
      treasury.last_account_update = isoTime((this.headBlock - 1) * 3000)
    } else {
      this.transfer(body.from, body.amount, body.memo, { to: body.to })
    }
    return {}
  }

  /** Payouts included in a block: [to, amount, memo] */
  get payouts() {
    return this.history
      .map(([, h]) => h.op[1])
      .filter((o) => o.from === 'bridge4')
      .map((o) => [o.to, o.amount, o.memo])
  }

  handler: Handler = (method, params) => {
    switch (method.split('.')[1]) {
      case 'get_accounts':
        for (const n of params[0]) {
          if (n.length > 16)
            throw new Error('Assert Exception:in_len <= sizeof(data)')
        }
        return params[0].map((n: string) => this.accounts[n]).filter(Boolean)
      case 'get_block_header': {
        if (params[0] > this.headBlock) return null
        const previous = params[0] - 1
        return {
          previous:
            previous.toString(16).padStart(8, '0') +
            sha(`hive-block-${previous}`).slice(0, 32),
          timestamp: isoTime(params[0] * 3000),
        }
      }
      case 'get_dynamic_global_properties':
        return { last_irreversible_block_num: this.headBlock - 1 }
      case 'get_account_history': {
        const [, start, limit] = params
        if (start !== -1 && start < limit - 1) {
          throw new Error('Assert Exception:args.start >= args.limit-1')
        }
        return this.history
          .filter(([id]) => start === -1 || id <= start)
          .slice(-limit)
      }
      case 'get_ops_in_block':
        // The account history service can be behind the blocks
        return params[0] <= this.headBlock - this.historyLagBlocks
          ? [
              {
                op: ['producer_reward', {}],
                timestamp: isoTime(params[0] * 3000),
              },
            ]
          : []
      case 'broadcast_transaction':
        return this.broadcast(params[0])
    }
    throw new Error(`unsupported ${method}`)
  }
}

/**
 * Point the config to local nodes. Call before importing anything which reads the config.
 * @param me run as this operator
 */
export const startMocks = async (
  hive: HiveMock,
  base: BaseMock,
  me?: string
) => {
  const hiveNodes = await Promise.all(
    [1, 2, 3].map(() => serve((m, p) => hive.handler(m, p)))
  )
  const baseNodes = await Promise.all(
    [1, 2, 3].map(() => serve((m, p) => base.handler(m, p)))
  )
  config.hive.nodes = hiveNodes
  config.base.sepolia.nodes = baseNodes
  config.hive.operator.username = me
  config.hive.operator.activeKey = me && keyOf(me).toString()
  config.general.knownPeers = []
}

/** Move the clock of this process and the chains */
export const travel = (ms: number) => {
  const now = Date.now
  Date.now = () => now() + ms
}

/** Add a burn directly and return it with its first attempt */
export const addPayout = async (id: string, to: string) => {
  const { hiveService } = await import('@/blockchain/hive/HiveService')
  const { addedChainServices } = await import('@/blockchain')
  const { Burn } = await import('@/core/Unwrap')
  const { pendingUnwraps } = await import('@/core/Unwraps')
  for (const node of (hiveService as any).nodes) node.knownUntil = Date.now()
  hiveService.knownUntil = Date.now()
  const burn = new Burn(addedChainServices.BASEHIVE, {
    blockTime: Date.now() / 1000 - 3600,
    trx: id,
    logIndex: 0,
    amount: 1000n,
    username: to,
  })
  // Not in the loop at the same time
  burn.restsUntil = Infinity
  pendingUnwraps.addBurn(burn)
  await (pendingUnwraps as any).process(burn)
  return burn
}

/** Add a pending deposit directly and return it. Its chain must be started */
export const addWrap = async (trxId: string, timestamp = Date.now()) => {
  const { Wrap } = await import('@/core/Wrap')
  const { pendingWraps } = await import('@/core/Wraps')
  const { addedChainServices } = await import('@/blockchain')
  const { BASEHIVE } = addedChainServices
  await BASEHIVE.hasMinted(trxId, 0)
  const address = '0x' + 'ab'.repeat(20)
  // The time of a block is in whole seconds
  const seconds = Math.floor(timestamp / 1000)
  const deposit = {
    trxId,
    opInTrx: 0,
    from: 'alice',
    timestamp: seconds * 1000,
  }
  const wrap = new Wrap(BASEHIVE, address, 10_000, deposit as TransferBody)
  pendingWraps.addWrap(wrap)
  return wrap
}

/**
 * Add a proposal by the memos of these operators, do the first step and return it
 * @param change e.g. "add-signer:alice"
 */
export const addProposal = async (
  chain: ChainSymbolKey,
  change: string,
  voters: string[]
): Promise<any> => {
  const { governance } = await import('@/governance/Governance')
  const blockNum = Math.floor(Date.now() / 3000) - 5
  const timestamp = blockNum * 3000
  for (const [i, from] of voters.entries()) {
    const end = i ? `vote:${change}:${blockNum}` : `start:${change}:0`
    const memo = `governance:${chain}:${end}`
    governance.addTransfer({ from, memo, blockNum, timestamp } as TransferBody)
  }
  const key = `${chain}:${change}:${blockNum}`
  const proposal = governance.proposals.get(key as ProposalKey)!
  await (governance as any).process(proposal)
  return proposal
}

/** The second valid form of a signature (n - s), which hived and the contract reject */
export const highS = (signature: string) => {
  const s = (ethers.N - BigInt('0x' + signature.slice(66)))
    .toString(16)
    .padStart(64, '0')
  const recovery = (parseInt(signature.slice(0, 2), 16) - 31) ^ 1
  return (31 + recovery).toString(16) + signature.slice(2, 66) + s
}

/** Wait for unhandled rejections which would stop the real process */
export const watchRejections = () => {
  const seen: unknown[] = []
  process.on('unhandledRejection', (e) => seen.push(e))
  return seen
}

/** Make every timer run faster, so the tests don't wait for the real intervals. Not the date */
export const speedUp = (factor: number) => {
  const { setTimeout: timeout, setInterval: interval } = globalThis
  globalThis.setTimeout = ((fn: any, ms = 0, ...args: any[]) =>
    timeout(fn, ms / factor, ...args)) as any
  globalThis.setInterval = ((fn: any, ms = 0, ...args: any[]) =>
    interval(fn, ms / factor, ...args)) as any
  const now = performance.now.bind(performance)
  performance.now = () => now() * factor
}
