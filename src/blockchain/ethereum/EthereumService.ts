import { ethers } from 'ethers'
import { ChainName, ChainService, UnwrapEvent } from '@/types/chain.types'
import { PrivateKey, PublicKey } from 'hive-tx'
import { logger, warnOnce } from '@/utils/logger'
import { config } from '@/core/config'
import { bytesToHex } from '@noble/hashes/utils.js'
import { checkThreshold, operators } from '@/network/Operators'
import { askMajority, callNode } from '@/utils/rpc.utils'
import { ContractArgs, Method } from '@/types/governance.types'
import { ContractLog, getContractLogs, wrappedHive } from './contract'

/** The function of the contract for every kind of proposal, and what it is about */
const PROPOSALS: Record<
  Method,
  { name: string; types: string[]; subject: 'signer' | 'threshold' | 'pause' }
> = {
  'add-signer': {
    name: 'addSigner',
    types: ['address', 'string'],
    subject: 'signer',
  },
  'remove-signer': {
    name: 'removeSigner',
    types: ['string'],
    subject: 'signer',
  },
  'update-threshold': {
    name: 'updateMultisigThreshold',
    types: ['uint8'],
    subject: 'threshold',
  },
  pause: { name: 'pause', types: [], subject: 'pause' },
  unpause: { name: 'unpause', types: [], subject: 'pause' },
}

/**
 * Follows one contract on Ethereum. Every question goes to all the nodes, and an answer
 * counts when more than half of them give the same one:
 * - Only finalized blocks are read. They never change, so all the good nodes have the
 *   same events in them
 * - The first read starts 30 days ago. After that no block is skipped, because an error
 *   leaves lastPolledBlock where it is and the next poll goes on from there
 */
export class EthereumService implements ChainService {
  // A burn needs about 15 minutes to be final, so asking more often gains nothing
  private readonly POLLING_INTERVAL = 60_000
  private readonly MAX_RANGE = 1000 // Blocks per request, some nodes reject more
  /** The newest finalized block is normally 13 to 20 minutes old */
  private readonly MAX_FINALITY_AGE = 40 * 60_000
  /** In a long read. Between two reads the state is always asked again */
  private readonly MAX_STATE_AGE = 60_000
  // Burns before this are ignored when the node starts - each block is ~12s
  private readonly historyDepth = config.general.historyDepth / 12_000
  private readonly network = config.eth.network
  private readonly nodes = this.network.nodes
  private readonly event = new EventTarget()
  /** The events are read until here - 0 before the first read */
  private lastPolledBlock = 0
  lastPolledAt = 0
  /** trx_id:op_in_trx of the claimed deposits. Only the operators can add one */
  private readonly minted: Set<string> = new Set()
  private readonly firstRead = Promise.withResolvers<void>()
  signers?: [username: string, address: string][]
  /** Nothing has enough signatures until it is known */
  multisigThreshold = Infinity
  paused?: boolean
  private stateReadAt = 0
  /** By public key, because it is slow and everyone can ask for the health */
  private readonly addresses: Map<string, string> = new Map()
  readonly name: ChainName = 'ETH'

  /** Takes either wHIVE or wHBD contract address - Both contracts should be identical */
  constructor(
    readonly contractAddress: string,
    readonly symbol: 'HIVE' | 'HBD',
    readonly genesis: number
  ) {
    if (!ethers.isAddress(contractAddress) || genesis === Infinity) {
      throw new Error(`No contract or genesis for w${symbol} in config.ts`)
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
      await this.readEvents()
      this.lastPolledAt = Date.now()
    } catch (e) {
      logger.warning(
        `The burns of w${this.symbol} are not up to date (will retry). If this stays, replace the bad nodes in ETH_NODES or correct the clock of this server:`,
        (e as Error).message
      )
    }
    setTimeout(() => this.poll(), this.POLLING_INTERVAL)
  }

  /**
   * What the operators can change in the contract. Read it before the events, because
   * the burns of a paused contract must wait
   */
  private async readState() {
    const [threshold, paused, signers] = await Promise.all([
      this.read('multisigThreshold').then(Number),
      this.read('paused'),
      this.readSigners(),
    ])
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

  /** Read the events of all the new blocks */
  private async readEvents() {
    const { number, time } = await this.getFinalizedBlock()
    if (!this.lastPolledBlock) {
      const start = Math.max(0, number - this.historyDepth)
      await this.checkNodes(start)
      this.lastPolledBlock = start
      logger.info(
        `Reading the claims and burns of w${this.symbol} after block ${this.lastPolledBlock}, about 30 days ago`
      )
    }
    while (this.lastPolledBlock < number) {
      const from = this.lastPolledBlock + 1
      await this.readRange(from, Math.min(number, from + this.MAX_RANGE - 1))
      // Bad nodes can make this take hours, and a pause must not wait for the end. Here
      // and not in readRange(), where an error would throw away the splits
      if (Date.now() - this.stateReadAt > this.MAX_STATE_AGE) {
        await this.readState()
      }
    }
    this.firstRead.resolve()
    // The nodes can agree and still be far behind, so this is not up to date
    if (Date.now() - time > this.MAX_FINALITY_AGE) {
      const date = new Date(time).toISOString()
      throw new Error(`the newest finalized block ${number} is from ${date}`)
    }
  }

  /**
   * Nodes of another chain, the contract of the other token and nodes which have deleted
   * the old events all give good looking answers, so nothing else would tell
   */
  private async checkNodes(start: number) {
    const { contractAddress, symbol, network } = this
    const { chainId } = network
    // The contract makes it from its name, address and chain
    const domain = ethers.TypedDataEncoder.hashDomain({
      name: `Wrapped ${symbol}`,
      version: '1',
      chainId,
      verifyingContract: contractAddress,
    })
    if ((await this.read('DOMAIN_SEPARATOR')) !== domain) {
      throw new Error(
        `${contractAddress} is not the contract of w${symbol} on the chain ${chainId}`
      )
    }
    // A block has events of someone. A rare one is empty, so the next try asks for another
    const block = ethers.toQuantity(start + Math.floor(Math.random() * 100))
    const filter = { fromBlock: block, toBlock: block }
    await askMajority(this.nodes, 'the old events', async (node, signal) => {
      const [log] = await callNode(node, 'eth_getLogs', [filter], { signal })
      if (!log?.blockTimestamp) {
        throw new Error('it has no events from 30 days ago or no blockTimestamp')
      }
      return true
    })
  }

  private getFinalizedBlock() {
    return askMajority(
      this.nodes,
      'the finalized block',
      async (node, signal) => {
        const block = await callNode(
          node,
          'eth_getBlockByNumber',
          ['finalized', false],
          { signal }
        )
        if (!block?.number) {
          throw new Error('it has no finalized block, is it synced?')
        }
        return {
          number: ethers.getNumber(block.number),
          time: ethers.getNumber(block.timestamp) * 1000,
        }
      }
    )
  }

  /**
   * Nodes limit the events of an answer, and anyone can burn many times in a few blocks.
   * So after an error read the two halves alone, the older one first. Only an error in a
   * single block stops the poll
   */
  private async readRange(from: number, to: number): Promise<void> {
    let logs
    try {
      logs = await askMajority(
        this.nodes,
        `the events of blocks ${from}-${to}`,
        (node, signal) =>
          getContractLogs(node, this.contractAddress, from, to, signal)
      )
    } catch (e) {
      if (from === to) {
        throw e
      }
      const middle = Math.floor((from + to) / 2)
      await this.readRange(from, middle)
      return this.readRange(middle + 1, to)
    }
    logs.forEach((log) => this.handleLog(log))
    // Not earlier, because everything after this is read again after an error
    this.lastPolledBlock = to
  }

  private handleLog({ topics, data, ...position }: ContractLog) {
    const { name, args } = wrappedHive.parseLog({ topics, data })!
    if (name === 'Wrap') {
      this.minted.add(`${args.trxId}:${args.opInTrx}`)
      return
    }
    let detail: UnwrapEvent
    try {
      const { amount, username } = args
      detail = { ...position, amount, username }
    } catch {
      // Anyone can burn to bytes which are not valid UTF-8 and reading them throws
      logger.warning(
        `Unwrap ${position.trx}:${position.logIndex} can't be paid, unreadable username`
      )
      return
    }
    // Dispatch a custom event to be picked up by this.onUnwrap()
    this.event.dispatchEvent(new CustomEvent('unwrap', { detail }))
  }

  /** Triggers on unwrap events, also on the ones which are already paid */
  onUnwrap(cb: (detail: UnwrapEvent) => void) {
    this.event.addEventListener('unwrap', (e) =>
      cb((e as CustomEvent<UnwrapEvent>).detail)
    )
  }

  /**
   * True once the claim of a deposit is final, about 15 minutes after it. Before the end
   * of the first read "no" would be a guess, and then the node signs all the old deposits
   * again after every start
   */
  async hasMinted(trxId: string, opInTrx: number) {
    await this.firstRead.promise
    return this.minted.has(`${trxId}:${opInTrx}`)
  }

  /** Signers of the contract as of the last poll - only the first call waits for the RPC */
  async getSigners() {
    return this.signers ?? this.readSigners()
  }

  private async readSigners() {
    const signers: [username: string, address: string][] =
      await this.read('getAllSigners')
    this.signers = signers
    return signers
  }

  /** Start time in ms of the last executed one about the same signer, threshold or pause */
  async getLastProposal(method: Method, target: string) {
    const { subject } = PROPOSALS[method]
    const key =
      subject === 'signer'
        ? ethers.id(target)
        : ethers.encodeBytes32String(subject)
    return Number(await this.read('lastProposal', key)) * 1000
  }

  /** Call a view function of the contract */
  private async read(name: string, ...args: string[]) {
    const data = wrappedHive.encodeFunctionData(name, args)
    const call = [{ to: this.contractAddress, data }, 'latest']
    const result = await askMajority(this.nodes, name, (node, signal) =>
      callNode(node, 'eth_call', call, { signal })
    )
    if (result === '0x') {
      throw new Error(`there is no contract at ${this.contractAddress}`)
    }
    return wrappedHive.decodeFunctionResult(name, result)[0]
  }

  /** Sign a message hash by the active key of operator
   * @returns String serialized signature (65 bytes)
   */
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

  /** Return true if the provided string is a valid Ethereum address */
  isAddress = ethers.isAddress

  /** Convert Hive public key to ETH address */
  toAddress(publicKey: string) {
    let address = this.addresses.get(publicKey)
    if (!address) {
      const pkey = PublicKey.from(publicKey)
      address = ethers.computeAddress('0x' + bytesToHex(pkey.key))
      this.addresses.set(publicKey, address)
    }
    return address
  }

  /** Hash wrap;address;amount;trx_id;op_in_trx;deadline;contract;chain_id */
  hashWrapMsg(
    address: string,
    amount: number,
    trxId: string,
    opInTrx: number,
    deadline: number
  ) {
    return this.hasher(
      ['string', 'wrap'],
      ['address', address],
      ['uint256', amount],
      ['string', trxId],
      ['uint32', opInTrx],
      ['uint256', deadline]
    )
  }

  /** Hash name;value;value;startedAt;contract;chain_id */
  hashProposal(method: Method, startedAt: number, args: ContractArgs) {
    const { name, types } = PROPOSALS[method]
    return this.hasher(
      ['string', name],
      ...types.map((type, i): [string, string | number] => [type, args[i]]),
      ['uint256', startedAt / 1000]
    )
  }

  /**
   * Keccak256 hash of the values with a ; between them, like in the contract.
   * The last two are always the contract address and the chain id
   */
  private hasher(...values: [type: string, value: string | number][]) {
    const parts: typeof values = [
      ...values,
      ['address', this.contractAddress],
      ['uint256', this.network.chainId],
    ]
    return ethers.solidityPackedKeccak256(
      // No ; after the last one
      parts.flatMap(([type]) => [type, 'string']).slice(0, -1),
      parts.flatMap(([, value]) => [value, ';']).slice(0, -1)
    )
  }
}
