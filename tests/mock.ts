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
          reply.error = { code: -32003, message: e.message, data: e.data }
        }
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(reply))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    })
  })

// ---- Base
const USER = ethers.getAddress('0x' + '11'.repeat(20))

export interface Burn {
  amount: bigint
  /** null = bytes which are not valid UTF-8 */
  username: string | null
  /** In seconds, an hour ago by default */
  time?: number
  messenger?: string
  /** The one for HIVE by default */
  contract?: string
}

/** A deposit which is minted, final by default */
interface Mint {
  trxId: string
  opInTrx: number
  isFinal?: boolean
  /** The one for HIVE by default */
  contract?: string
}

export class BaseMock {
  private readonly startedAt = Math.floor(Date.now() / 1000)
  /** What the nodes say about the time of the finalized block. Follows the clock by default */
  finalizedTime?: number
  /** The burns of both contracts. The position in the ones of its contract is the id */
  burns: Burn[] = []
  /** So many burns of a contract are final */
  finalBurns = Infinity
  mints: Mint[] = []
  /** Answers of the other view functions of the contract */
  views: Record<string, any> = {
    multisigThreshold: 2,
    paused: false,
  }
  signers: [string, string][] = []
  /** ETH of the gas keys. A key without a line has enough */
  balances: Record<string, bigint> = {}
  nonces: Record<string, number> = {}
  /** Every transaction which a node accepted */
  sent: ethers.Transaction[] = []
  /** Not in a block yet */
  pending: ethers.Transaction[] = []
  /** Otherwise the transactions stay pending, for example because the gas price is higher */
  isMining = true
  /** Every request for burns: from, limit */
  pages: [number, number][] = []

  handler: Handler = (method, params) => {
    switch (method) {
      case 'eth_getBlockByNumber': {
        if (params[0] !== 'finalized') break
        const now = Math.floor(Date.now() / 1000)
        return {
          timestamp: ethers.toQuantity(this.finalizedTime ?? now - 900),
        }
      }
      case 'eth_call': {
        const [{ to, data }, block] = params
        const fn = wrappedHive.getFunction(data.slice(0, 10))!
        const args = wrappedHive.decodeFunctionData(fn, data)
        const value = this.view(to, fn.name, args, block === 'finalized')
        return wrappedHive.encodeFunctionResult(fn, [value])
      }
      case 'eth_estimateGas':
        this.checkWrap(params[0].to, params[0].data)
        return ethers.toQuantity(100_000)
      case 'eth_getTransactionCount':
        return ethers.toQuantity(this.nonces[params[0]] ?? 0)
      case 'eth_sendRawTransaction':
        return this.send(ethers.Transaction.from(params[0]))
    }
    throw new Error(`unsupported ${method} ${params}`)
  }

  private view(to: string, name: string, args: any[], isFinal: boolean) {
    const { hive } = config.base.sepolia.contract
    const isHere = ({ contract = hive }: Burn | Mint) => contract === to
    const burns = this.burns
      .filter(isHere)
      .slice(0, isFinal ? this.finalBurns : undefined)
    switch (name) {
      case 'DOMAIN_SEPARATOR':
        return ethers.TypedDataEncoder.hashDomain(this.getDomain(to))
      case 'getAllSigners':
        return this.signers
      case 'burnCount':
        return burns.length
      case 'getBurns': {
        // The others can still disappear, and a payout can't be undone
        if (!isFinal) throw new Error('only the final burns count')
        const [from, limit] = args.map(Number)
        this.pages.push([from, limit])
        return burns.slice(from, from + limit).map((burn) => ({
          time: this.startedAt - 3600,
          messenger: USER,
          ...burn,
          username:
            burn.username === null
              ? '0xff6263'
              : ethers.toUtf8Bytes(burn.username),
        }))
      }
      case 'hasMinted':
        return this.mints.some(
          (mint) =>
            isHere(mint) &&
            mint.trxId === args[0] &&
            Number(mint.opInTrx) === Number(args[1]) &&
            (mint.isFinal !== false || !isFinal)
        )
    }
    // A view with arguments is written as name:argument:argument
    return this.views[[name, ...args].join(':')] ?? 0
  }

  /** Same rules as a node */
  private send(trx: ethers.Transaction) {
    if (this.sent.some(({ hash }) => hash === trx.hash)) {
      throw new Error('already known')
    }
    const { nonce, gasLimit, maxFeePerGas } = trx
    const from = trx.from!
    if (nonce < (this.nonces[from] ?? 0)) {
      throw new Error('nonce too low')
    }
    if (this.pending.some((other) => other.nonce === nonce)) {
      throw new Error('replacement transaction underpriced')
    }
    const balance = this.balances[from] ?? 10n ** 16n
    if (balance < gasLimit * maxFeePerGas!) {
      throw new Error(`insufficient funds for gas * price: have ${balance}`)
    }
    this.sent.push(trx)
    this.pending.push(trx)
    if (this.isMining) this.mine()
    return trx.hash
  }

  /** Put the pending transactions in a block */
  mine() {
    for (const { from, to, data } of this.pending.splice(0)) {
      this.nonces[from!] = (this.nonces[from!] ?? 0) + 1
      try {
        const [, , trxId, opInTrx] = this.checkWrap(to!, data)
        const isFinal = false
        this.mints.push({ trxId, opInTrx, contract: to!, isFinal })
      } catch {
        // It is in the block, but does nothing
      }
    }
  }

  /** Same rules as the contract */
  private checkWrap(to: string, data: string) {
    const args = wrappedHive.decodeFunctionData('wrap', data).toArray()
    const [recipient, amount, trxId, opInTrx, deadline, signatures] = args
    const types =
      'address recipient,uint256 amount,string trxId,uint32 opInTrx,uint256 deadline'
    const Wrap = types.split(',').map((field) => {
      const [type, name] = field.split(' ')
      return { type, name }
    })
    const hash = ethers.TypedDataEncoder.hash(
      this.getDomain(to),
      { Wrap },
      { recipient, amount, trxId, opInTrx, deadline }
    )
    const signers = new Set(
      signatures
        .map((signature: string) => ethers.recoverAddress(hash, signature))
        .filter((address: string) =>
          this.signers.some(([, a]) => a === address)
        )
    )
    const errors: Record<string, boolean> = {
      DepositExpired: deadline * 1000n < Date.now(),
      AlreadyMinted: this.view(to, 'hasMinted', [trxId, opInTrx], false),
      NotEnoughSignatures: signers.size < this.views.multisigThreshold,
      EnforcedPause: this.views.paused,
    }
    const error = Object.keys(errors).find((name) => errors[name])
    if (error) {
      // This is all that the nodes say about it
      const data = wrappedHive.encodeErrorResult(error, [])
      throw Object.assign(new Error('execution reverted'), { data })
    }
    return args
  }

  private getDomain(verifyingContract: string) {
    const { chainId, contract } = config.base.sepolia
    const token = verifyingContract === contract.hbd ? 'HBD' : 'HIVE'
    const name = `Wrapped ${token}`
    return { name, version: '1', chainId, verifyingContract }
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

/** The id of a burn in the contract for HIVE */
export const burnId = (index: number) =>
  `${config.base.sepolia.contract.hive}:${index}`

let nextIndex = 1000

/** Add a burn directly and return it with its first attempt */
export const addPayout = async (to: string, index = nextIndex++) => {
  const { hiveService } = await import('@/blockchain/hive/HiveService')
  const { addedChainServices } = await import('@/blockchain')
  const { Burn } = await import('@/core/Unwrap')
  const { pendingUnwraps } = await import('@/core/Unwraps')
  for (const node of (hiveService as any).nodes) node.knownUntil = Date.now()
  hiveService.knownUntil = Date.now()
  const burn = new Burn(addedChainServices.BASEHIVE, {
    blockTime: Date.now() / 1000 - 3600,
    index,
    messenger: USER,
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
export const addWrap = async (
  trxId: string,
  timestamp = Date.now(),
  chain: 'BASEHIVE' | 'BASEHBD' = 'BASEHIVE'
) => {
  const { Wrap } = await import('@/core/Wrap')
  const { pendingWraps } = await import('@/core/Wraps')
  const { addedChainServices } = await import('@/blockchain')
  const service = addedChainServices[chain]
  await service.ready
  const address = ethers.getAddress('0x' + 'ab'.repeat(20))
  // The time of a block is in whole seconds
  const seconds = Math.floor(timestamp / 1000)
  const deposit = {
    trxId,
    // Not the usual 0, so nobody can forget to use it
    opInTrx: 1,
    from: 'alice',
    amount: '10.000 HIVE',
    timestamp: seconds * 1000,
  }
  const wrap = new Wrap(service, address, 10_000, deposit as TransferBody)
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
