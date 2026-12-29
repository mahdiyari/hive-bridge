import { ethers } from 'ethers'
import { ChainName, ChainService, UnwrapEvent } from '@/types/chain.types'
import { PrivateKey, PublicKey } from 'hive-tx'
import { logger, warnOnce } from '@/utils/logger'
import { config, majority } from '@/core/config'
import { checkThreshold, operators } from '@/network/Operators'
import { askAll, askMajority, askReached, callNode } from '@/utils/rpc.utils'
import { ContractArgs, Method } from '@/types/governance.types'
import { hiveService } from '@/blockchain/hive/HiveService'
import { sleep } from '@/utils/time.utils'
import type { Wrap } from '@/core/Wrap'
import { decodeBurn, splitBurns, wrappedHive } from './contract'
import { sendTransaction } from './sendTransaction'

/** What we sign for every kind of proposal, as in the contract, and what it is about */
const PROPOSALS: Record<
  Method,
  { type: string; subject: 'signer' | 'threshold' | 'pause' }
> = {
  'add-signer': {
    type: 'AddSigner(address addr,string username,uint256 startedAt)',
    subject: 'signer',
  },
  'remove-signer': {
    type: 'RemoveSigner(string username,uint256 startedAt)',
    subject: 'signer',
  },
  'update-threshold': {
    type: 'UpdateMultisigThreshold(uint8 newThreshold,uint256 startedAt)',
    subject: 'threshold',
  },
  pause: { type: 'Pause(uint256 startedAt)', subject: 'pause' },
  unpause: { type: 'Unpause(uint256 startedAt)', subject: 'pause' },
}

/** A block of Base needs 13 to 33 minutes to be final, and after that it never changes */
type Block = 'latest' | 'finalized'

/**
 * Follows one contract on Base. Every question goes to all the nodes, and more than half
 * of them decide:
 * - The burns are read from the list in the contract as it is in the newest finalized
 *   block. The nodes don't finalize at the same time, so some of them can't confirm the
 *   newest burns yet. Those come with one of the next polls
 * - The first read starts 30 days ago. After that no burn is skipped, because an error
 *   leaves nextBurn where it is and the next poll goes on from there
 */
export class BaseService implements ChainService {
  // A burn needs much longer to be final, so asking more often gains nothing
  private readonly POLLING_INTERVAL = 60_000
  /** Burns per request. Even with the longest usernames all public nodes allow so many */
  private readonly PAGE = 200
  /**
   * Both tries of callNode(). A slow node can be the one which confirms the newest burns, and
   * without it they would look as if they didn't exist
   */
  private readonly MAX_PAGE_LEAD = 11_000
  /** Of more than half of the nodes it was at most 29 minutes */
  private readonly MAX_FINALITY_AGE = 60 * 60_000
  /** In a long read. Between two reads the state is always asked again */
  private readonly MAX_STATE_AGE = 60_000
  /** A block takes 200 ms */
  private readonly MAX_MINT_TIME = 30_000
  private readonly network = config.base.network
  private readonly nodes = this.network.nodes
  private readonly listeners: ((event: UnwrapEvent) => void)[] = []
  /** The burns before this one are read. Unknown before the first read */
  private nextBurn?: number
  lastPolledAt = 0
  private readonly started = Promise.withResolvers<void>()
  readonly ready = this.started.promise
  readonly contractAddress: string
  signers?: [username: string, address: string][]
  /** Nothing has enough signatures until it is known */
  multisigThreshold = Infinity
  paused?: boolean
  private stateReadAt = 0
  /** By public key, because it is slow and everyone can ask for the health */
  private readonly addresses: Map<string, string> = new Map()
  readonly name: ChainName = 'BASE'

  constructor(
    contractAddress: string,
    readonly symbol: 'HIVE' | 'HBD',
    readonly genesis: number
  ) {
    if (!ethers.isAddress(contractAddress) || genesis === Infinity) {
      throw new Error(`No contract or genesis for w${symbol} in config.ts`)
    }
    // One spelling, because it is in the memos of the payouts. With another one the old
    // payouts are unknown, and the burns are paid again
    this.contractAddress = ethers.getAddress(contractAddress)
  }

  /** The contract makes it from its name, address and chain. Part of every signature */
  private get domain() {
    return {
      name: `Wrapped ${this.symbol}`,
      version: '1',
      chainId: this.network.chainId,
      verifyingContract: this.contractAddress,
    }
  }

  /** Start after onUnwrap(), because every burn comes only once */
  start() {
    this.poll()
  }

  /** The next poll starts after this one, so they never overlap */
  private async poll() {
    try {
      await this.readState()
      this.started.resolve()
      await this.readBurns()
      await this.checkFinality()
      this.lastPolledAt = Date.now()
    } catch (e) {
      logger.warning(
        `The burns of w${this.symbol} are not up to date (will retry). If this stays, replace the bad nodes in BASE_NODES or correct the clock of this server:`,
        (e as Error).message
      )
    }
    setTimeout(() => this.poll(), this.POLLING_INTERVAL)
  }

  /**
   * What the operators can change in the contract. Read it before the burns, because
   * the burns of a paused contract must wait
   */
  private async readState() {
    const [separator, threshold, paused, signers] = await Promise.all([
      this.read('DOMAIN_SEPARATOR'),
      this.read('multisigThreshold').then(Number),
      this.read('paused'),
      this.readSigners(),
    ])
    // Nodes of another chain and the contract of the other token give good looking answers
    if (separator !== ethers.TypedDataEncoder.hashDomain(this.domain)) {
      const { contractAddress, symbol, network } = this
      throw new Error(
        `${contractAddress} is not the contract of w${symbol} on the chain ${network.chainId}`
      )
    }
    if (threshold !== this.multisigThreshold) {
      logger.info(`w${this.symbol} needs ${threshold} signatures now`)
    }
    this.multisigThreshold = threshold
    // Nothing to say about a contract which was never paused
    if (paused !== (this.paused ?? false)) {
      logger.warning(
        `The contract of w${this.symbol} is ${
          paused
            ? 'paused now. Before a restart in a long pause see the README about burns older than 8 days'
            : 'not paused now'
        }`
      )
    }
    this.paused = paused
    this.stateReadAt = Date.now()
    this.checkSigners(signers)
  }

  /** Nothing else tells that our signatures don't count, or that a vote was forgotten here */
  private checkSigners(signers: [username: string, address: string][]) {
    const { username, activeKey } = config.hive.operator
    const contract = `the w${this.symbol} contract`
    const key = activeKey && PrivateKey.from(activeKey).createPublic()
    const address = key && this.toAddress(key.toString())
    const isSigner = signers.some(([u, a]) => u === username && a === address)
    if (key && !isSigner) {
      warnOnce(
        `${username} with the address ${address} is not a signer of ${contract}, so our signatures don't count there. The operators can change it with proposals`
      )
    }
    const toList = (names: Iterable<string>) => [...names].sort().join(', ')
    const names = toList(signers.map(([name]) => name))
    const onHive = toList(operators.keys())
    if (names !== onHive) {
      warnOnce(
        `The signers of ${contract} are ${names}, but the operators on Hive are ${onHive}. The operators can change it with proposals`
      )
    }
    checkThreshold(contract, this.multisigThreshold, signers.length)
  }

  /** Read all the new burns */
  private async readBurns() {
    this.nextBurn ??= await this.findStart()
    let burns
    do {
      burns = await this.getBurns(this.nextBurn, this.PAGE)
      // Finding the start and many burns can take minutes, and a pause must be known before
      // the burns are handed over
      if (Date.now() - this.stateReadAt > this.MAX_STATE_AGE) {
        await this.readState()
      }
      for (const burn of burns) {
        this.handleBurn(this.nextBurn, burn)
        this.nextBurn++
      }
    } while (burns.length === this.PAGE)
  }

  /** Go back from the newest burn until one is older than the payouts which we know */
  private async findStart() {
    let start = await askReached(
      this.nodes,
      `the number of burns of w${this.symbol}`,
      async (node, signal) => {
        const count = await this.ask(node, 'burnCount', [], 'finalized', signal)
        return ethers.getNumber(count === '0x' ? 0 : count)
      }
    )
    let time = Infinity
    while (start > 0 && time >= hiveService.payoutsSince) {
      start = Math.max(0, start - this.PAGE)
      const [burn] = await this.getBurns(start, 1)
      // Without a majority it is a new one, or it doesn't exist
      time = burn ? Number(burn.time) * 1000 : Infinity
    }
    logger.info(`Reading the burns of w${this.symbol} from number ${start} on`)
    return start
  }

  /**
   * The burns from this one on, until the first which not more than half of all the nodes
   * show at its position. So a node can neither invent one nor hold up the others
   */
  private async getBurns(from: number, limit: number) {
    const pages = await askAll(
      this.nodes,
      `the burns of w${this.symbol}`,
      async (node, signal) => {
        const args = [from, limit]
        const page = await this.ask(node, 'getBurns', args, 'finalized', signal)
        return splitBurns(page, limit)
      },
      this.MAX_PAGE_LEAD
    )
    const burns: ethers.Result[] = []
    while (true) {
      const shown = pages.map((page) => page[burns.length])
      const agreed = shown.find(
        (burn) =>
          burn && shown.filter((b) => b === burn).length >= majority(this.nodes)
      )
      if (!agreed) {
        return burns
      }
      burns.push(decodeBurn(agreed))
    }
  }

  private handleBurn(index: number, burn: ethers.Result) {
    let username: string
    try {
      username = ethers.toUtf8String(burn.username)
    } catch {
      logger.warning(
        `Unwrap ${this.contractAddress}:${index} of ${burn.messenger} can't be paid, unreadable username`
      )
      return
    }
    const { messenger, amount } = burn
    const event = {
      index,
      blockTime: Number(burn.time),
      messenger,
      amount,
      username,
    }
    this.listeners.forEach((listener) => listener(event))
  }

  /** The nodes can agree and still be far behind, so the burns are not up to date */
  private async checkFinality() {
    const time = await askReached(
      this.nodes,
      'the finalized block',
      async (node, signal) => {
        const params = ['finalized', false]
        const block = await callNode(node, 'eth_getBlockByNumber', params, {
          signal,
        })
        if (!block) {
          throw new Error('it has no finalized block, is it synced?')
        }
        return ethers.getNumber(block.timestamp) * 1000
      }
    )
    if (Date.now() - time > this.MAX_FINALITY_AGE) {
      const date = new Date(time).toISOString()
      throw new Error(`the newest finalized block is from ${date}`)
    }
  }

  /** Every burn comes once, also the ones which are already paid */
  onUnwrap(listener: (event: UnwrapEvent) => void) {
    this.listeners.push(listener)
  }

  async hasMinted(trxId: string, opInTrx: number, block: Block) {
    return (await this.read('hasMinted', [trxId, opInTrx], block)) ?? false
  }

  async mint(data: Wrap['data'], signatures: string[]) {
    const { address, amount, trxId, opInTrx, deadline } = data
    const args = [address, amount, trxId, opInTrx, deadline, signatures]
    const from = await sendTransaction(
      this.contractAddress,
      wrappedHive.encodeFunctionData('wrap', args)
    )
    const end = performance.now() + this.MAX_MINT_TIME
    // Not the receipt, because the mint of another node is fine too. The nodes don't have the
    // new block at the same time, so here an error only means not yet
    while (
      !(await this.hasMinted(trxId, opInTrx, 'latest').catch(() => false))
    ) {
      if (performance.now() > end) {
        throw new Error(
          `the transaction of ${from} is not in a block yet. Is there enough ETH? It also waits while the gas price is above maxFeePerGas in config.ts`
        )
      }
      await sleep(1_000)
    }
  }

  async getSigners() {
    return this.signers ?? this.readSigners()
  }

  private async readSigners() {
    const signers: [username: string, address: string][] = await this.read(
      'getAllSigners'
    )
    this.signers = signers
    return signers
  }

  async getLastProposal(method: Method, target: string) {
    const { subject } = PROPOSALS[method]
    const key =
      subject === 'signer'
        ? ethers.id(target)
        : ethers.encodeBytes32String(subject)
    return Number(await this.read('lastProposal', [key])) * 1000
  }

  /** Call a view function of the contract - undefined if it is too new to be final */
  private async read(name: string, args: any[] = [], block: Block = 'latest') {
    const result = await askMajority(this.nodes, name, (node, signal) =>
      this.ask(node, name, args, block, signal)
    )
    if (result === '0x') {
      if (block === 'finalized') return undefined
      throw new Error(`there is no contract at ${this.contractAddress}`)
    }
    return wrappedHive.decodeFunctionResult(name, result)[0]
  }

  /** The answer of one node, which can be wrong - 0x if there is no contract */
  private ask(
    node: string,
    name: string,
    args: any[],
    block: Block,
    signal: AbortSignal
  ): Promise<string> {
    const data = wrappedHive.encodeFunctionData(name, args)
    const params = [{ to: this.contractAddress, data }, block]
    return callNode(node, 'eth_call', params, { signal })
  }

  async signMsgHash(msgHash: string) {
    const { activeKey } = config.hive.operator
    if (!activeKey) {
      throw new Error('No ACTIVE_KEY in .env')
    }
    const signingKey = new ethers.SigningKey(PrivateKey.from(activeKey).key)
    return signingKey.sign(msgHash).serialized
  }

  /**
   * Get the address which made the signature and the canonical form of it.
   * The same signature has several forms (v = 0/1, 64 bytes, high s) but the
   * contract only accepts one, so never store the received string
   */
  recoverSignature(msgHash: string, signature: string) {
    try {
      let sig = ethers.Signature.from(signature)
      if (!sig.isValid()) {
        sig = ethers.Signature.from({
          r: sig.r,
          s: ethers.toBeHex(ethers.N - BigInt(sig._s), 32),
          yParity: sig.yParity ? 0 : 1,
        })
      }
      return {
        signer: ethers.recoverAddress(msgHash, sig),
        signature: sig.serialized,
      }
    } catch {
      return undefined
    }
  }

  /** Without the capital letters of the checksum nobody would notice a typo */
  isRecipient(address: string) {
    // Tokens which are sent to one of the two contracts are lost
    const { hive, hbd } = this.network.contract
    const useless = [ethers.ZeroAddress, hive, hbd].map(ethers.getAddress)
    return (
      ethers.isAddress(address) &&
      ethers.getAddress(address) === address &&
      !useless.includes(address)
    )
  }

  /** Convert Hive public key to an address on Base */
  toAddress(publicKey: string) {
    const address =
      this.addresses.get(publicKey) ??
      ethers.computeAddress(ethers.hexlify(PublicKey.from(publicKey).key))
    this.addresses.set(publicKey, address)
    return address
  }

  hashWrapMsg(
    address: string,
    amount: number,
    trxId: string,
    opInTrx: number,
    deadline: number
  ) {
    return this.hash(
      'Wrap(address recipient,uint256 amount,string trxId,uint32 opInTrx,uint256 deadline)',
      [address, amount, trxId, opInTrx, deadline]
    )
  }

  hashProposal(method: Method, startedAt: number, args: ContractArgs) {
    return this.hash(PROPOSALS[method].type, [...args, startedAt / 1000])
  }

  /** EIP-712 hash of the values, in the order of the type */
  private hash(type: string, values: (string | number)[]) {
    // The text of a type looks like a function, so ethers can read the fields from it
    const { name, inputs } = ethers.FunctionFragment.from(`function ${type}`)
    return ethers.TypedDataEncoder.hash(
      this.domain,
      { [name]: [...inputs] },
      Object.fromEntries(inputs.map(({ name }, i) => [name, values[i]]))
    )
  }
}
