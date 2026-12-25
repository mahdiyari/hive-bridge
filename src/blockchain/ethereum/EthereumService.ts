import { ethers } from 'ethers'
import { erc20ABI } from './contracts/erc20.abi'
import { ChainService, UnwrapEvent } from '@/types/chain.types'
import { PrivateKey, PublicKey } from 'hive-tx'
import { logger } from '@/utils/logger'
import { ChainName } from '@/types/chain.types'
import { config, majority } from '@/core/config'
import { bytesToHex } from '@noble/hashes/utils.js'
import { runWithRetry } from '@/utils/retry.utils'
import { sleep } from '@/utils/time.utils'
import { Method } from '@/types/governance.types'

const BadData = () => new Error('Bad data received from contract.')
const NoSignersFound = () => new Error('No signers returned from the contract.')
const NotASigner = (username: string) =>
  new Error(`${username} is not a signer.`)
const BadMethod = (method: string) =>
  new Error(`Got a bad proposal method: ${method}`)

export class EthereumService implements ChainService {
  private readonly POLLING_INTERVAL = 20_000 // 20s
  private readonly RPC_TIMEOUT = 10_000 // 10s - ethers waits 5 minutes by default
  private readonly MAX_RANGE = 500 // Blocks per request, some nodes reject more
  // Burns before this are ignored when the node starts - each block is ~12s
  private readonly historyDepth = config.general.wrapCutoff / 12_000
  private readonly nodes = config.eth.testing
    ? config.eth.sepolia.nodes
    : config.eth.mainnet.nodes
  private provider!: ethers.FallbackProvider
  private contract!: ethers.Contract
  private readonly event = new EventTarget()
  private signers?: [username: string, address: string][]
  private signersRequest?: Promise<[username: string, address: string][]>
  lastPolledBlock = 0
  readonly contractAddress: string
  readonly logIndexFromBlock = config.eth.testing
    ? config.eth.sepolia.logIndexFromBlock
    : config.eth.mainnet.logIndexFromBlock
  readonly chainId = config.eth.testing ? 0xaa36a7 : 0x1
  multisigThreshold = 1 // updates regularly
  readonly symbol: 'HIVE' | 'HBD'
  readonly name: ChainName = 'ETH'

  /** Takes either wHIVE or wHBD contract address - Both contracts should be identical */
  constructor(contractAddress: string, symbol: 'HIVE' | 'HBD') {
    this.symbol = symbol
    this.contractAddress = contractAddress
    if (this.nodes.length === 0) {
      throw new Error('Missing Ethereum nodes from config file')
    }
    if (!config.eth.testing && this.nodes.length < 3) {
      throw new Error('At least 3 Ethereum nodes are required')
    }
    if (this.nodes.length < 3) {
      logger.warning('Less than 3 Ethereum nodes, a bad one can lie or stop us')
    }
    this.connect()
  }

  /**
   * FallbackProvider never uses a node again if its first call failed, so call
   * this again after an error
   */
  private connect() {
    const providers = this.nodes.map((node) => {
      const request = new ethers.FetchRequest(node)
      request.timeout = this.RPC_TIMEOUT
      // Without staticNetwork a node which doesn't answer blocks all the others
      const provider = new ethers.JsonRpcProvider(request, this.chainId, {
        staticNetwork: true,
      })
      return { provider, stallTimeout: 1000 }
    })
    // FallbackProvier calls multiple nodes at the same time and cross-checks by quorum
    this.provider = new ethers.FallbackProvider(providers, this.chainId, {
      quorum: majority(this.nodes),
    })
    this.contract = new ethers.Contract(
      this.contractAddress,
      erc20ABI,
      this.provider
    )
  }

  /** Start after p2p network */
  start() {
    this.poll()
  }

  /** The next poll starts after this one, so they never overlap */
  private async poll() {
    try {
      await this.getMultisigThreshold()
      await this.updateSigners()
      await this.getUnwrapEvents()
    } catch (e) {
      logger.warning('Failed fetching Unwrap events (will retry)', e)
      this.connect()
    }
    setTimeout(() => this.poll(), this.POLLING_INTERVAL)
  }

  /** Triggers on unwrap events */
  onUnwrap(cb: (detail: UnwrapEvent) => void | Promise<void>) {
    this.event.addEventListener('unwrap', (e) => {
      const { detail } = e as CustomEvent<UnwrapEvent>
      runWithRetry(`Unwrap ${detail.trx}:${detail.logIndex}`, () => cb(detail))
    })
  }

  /** Every pair (trx_id, op_in_trx) can mint once */
  async hasMinted(trxId: string, opInTrx: number): Promise<boolean> {
    try {
      const result = await this.contract.hasMinted(trxId, opInTrx)
      if (typeof result !== 'boolean') {
        throw new Error(`Expected boolean but got ${result}`)
      }
      return result
    } catch (e) {
      // I don't think we need to panic here
      logger.warning('Might want to investigate this error:', e)
      // Returning false shouldn't cause any problems
      return false
    }
  }

  /** Hash wrap;address;amount;trx_id;op_in_trx;contract */
  hashWrapMsg(address: string, amount: number, trxId: string, opInTrx: number) {
    // https://github.com/mahdiyari/hive-bridge-eth/blob/0294e02ef8f621ab48e8d7ecf7ac3d88254dd5ed/contracts/WrappedHive.sol#L283
    return this.hasher(
      ['string', 'wrap'],
      ['address', address],
      ['uint256', amount],
      ['string', trxId],
      ['uint32', opInTrx]
    )
  }

  /** Sign a message hash by the active key of operator
   * @returns String serialized signature (65 characters)
   */
  async signMsgHash(msgHash: string) {
    const ACTIVE_KEY = config.hive.operator.activeKey
    if (!ACTIVE_KEY) {
      throw new Error('No ACTIVE_KEY found in .env but signMsgHash was called.')
    }
    const signingKey = new ethers.SigningKey(PrivateKey.from(ACTIVE_KEY).key)
    return signingKey.sign(msgHash).serialized
  }

  /** Return true if the provided string is a valid Ethereum address */
  isAddress = ethers.isAddress

  /** Convert Hive public key to ETH address */
  toAddress(publicKey: string) {
    const pkey = PublicKey.from(publicKey)
    const hexPubKey = '0x' + bytesToHex(pkey.key)
    return ethers.computeAddress(hexPubKey)
  }

  async hashUpdateMultisigThresholdMsg(newThreshold: number, nonce: number) {
    // updateMultisigThreshold;{newThreshold};{nonceUpdateThreshold};{contract}
    return this.hasher(
      ['string', 'updateMultisigThreshold'],
      ['uint8', newThreshold],
      ['uint256', nonce]
    )
  }
  async hashAddSignerMsg(username: string, address: string, nonce: number) {
    // addSigner;{addr};{username};{nonceAddSigner};{contract}
    return this.hasher(
      ['string', 'addSigner'],
      ['address', address],
      ['string', username],
      ['uint256', nonce]
    )
  }
  async hashRemoveSignerMsg(username: string, nonce: number) {
    // removeSigner;{addr};{nonceRemoveSigner};{contract}
    // Because we derive the address from the active key, the operator might
    // change the key and then the saved address won't match the active key
    // so we get the saved address in order to remove that address
    const address = await this.getOperatorAddress(username)
    return this.hasher(
      ['string', 'removeSigner'],
      ['address', address],
      ['uint256', nonce]
    )
  }
  async hashPauseMsg(nonce: number) {
    // pause;{noncePause};{contract}
    return this.hasher(['string', 'pause'], ['uint256', nonce])
  }
  async hashUnPauseMsg(nonce: number) {
    // unpause;{nonceUnpause};{contract}
    return this.hasher(['string', 'unpause'], ['uint256', nonce])
  }

  async getNonce(method: Method, retries = 0): Promise<number> {
    try {
      if (method === 'add-signer') {
        return Number(await this.contract.nonceAddSigner())
      }
      if (method === 'remove-signer') {
        return Number(await this.contract.nonceRemoveSigner())
      }
      if (method === 'update-threshold') {
        return Number(await this.contract.nonceUpdateThreshold())
      }
      if (method === 'pause') {
        return Number(await this.contract.noncePause())
      }
      if (method === 'unpause') {
        return Number(await this.contract.nonceUnpause())
      }
    } catch {
      if (retries > 20) {
        throw BadData()
      }
      await sleep(100)
      return this.getNonce(method, ++retries)
    }
    throw BadMethod(method)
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

  /** Signers of the contract as of the last poll - only the first call waits for the RPC */
  async getSigners(): Promise<[string, string][]> {
    return this.signers ?? this.updateSigners()
  }

  private async updateSigners() {
    // If already waiting for a rpc call, don't call again
    this.signersRequest ??= this.contract.getAllSigners()
    try {
      const signers = await this.signersRequest
      if (!signers) {
        throw NoSignersFound()
      }
      this.signers = signers
      return signers
    } finally {
      this.signersRequest = undefined
    }
  }

  /** Return the added address of an operator from their username
   * @throws Error when no signers found or username is not a signer
   */
  private async getOperatorAddress(username: string): Promise<string> {
    const signers = await this.getSigners()
    for (const signer of signers) {
      if (signer[0] === username) {
        return signer[1]
      }
    }
    throw NotASigner(username)
  }

  /** Call periodically to get the current multiSigThreshold from the contract */
  private getMultisigThreshold = async () => {
    try {
      const newValue = Number(await this.contract.multisigThreshold())
      if (!isNaN(newValue) && newValue !== this.multisigThreshold) {
        this.multisigThreshold = newValue
        logger.info(`ERC20 ${this.symbol} multiSigThreshold=${newValue}`)
      }
    } catch (error) {
      logger.debug('Error fetching multisig threshold (will retry):', error)
    }
  }

  /** Call periodically to get the Unwrap events from the contract to perform an Unwrap */
  private async getUnwrapEvents(retries = 0): Promise<void> {
    const finalizedBlock = await this.provider
      .getBlock('finalized')
      .catch(() => {})
    // headblock can be a bitch in quorum so be patient
    if (!finalizedBlock) {
      if (retries < 3) {
        await sleep(1000)
        return this.getUnwrapEvents(++retries)
      } else {
        throw BadData()
      }
    }
    const safeBlock = finalizedBlock.number
    // We don't need the too old data when starting. After that never skip a block
    this.lastPolledBlock ||= Math.max(0, safeBlock - this.historyDepth)
    while (safeBlock > this.lastPolledBlock) {
      const filter = this.contract.filters.Unwrap()
      const fromBlock = this.lastPolledBlock + 1
      const toBlock = Math.min(safeBlock, this.lastPolledBlock + this.MAX_RANGE)
      const results = await this.contract.queryFilter(
        filter,
        fromBlock,
        toBlock
      )
      if (
        results.some(
          ({ blockNumber }) => blockNumber < fromBlock || blockNumber > toBlock
        )
      ) {
        throw BadData()
      }
      const unwraps: UnwrapEvent[] = []
      for (const event of results) {
        const eventLog = <ethers.EventLog>event
        const blockTime = (await eventLog.getBlock()).timestamp
        try {
          unwraps.push({
            blockNum: eventLog.blockNumber,
            blockTime,
            trx: eventLog.transactionHash,
            logIndex: eventLog.index,
            messenger: eventLog.args[0],
            amount: eventLog.args[1],
            username: eventLog.args[2],
          })
        } catch {
          // Anyone can burn to bytes which are not valid UTF-8 and reading them throws
          logger.warning(
            `Unwrap ${eventLog.transactionHash}:${eventLog.index} can't be paid, unreadable username`
          )
        }
      }
      // An RPC error above repeats the whole range so dispatch only after it
      for (const detail of unwraps) {
        // Dispatch a custom event to be picked up by this.onUnwrap()
        this.event.dispatchEvent(new CustomEvent('unwrap', { detail }))
      }
      this.lastPolledBlock = toBlock
    }
  }
  /**
   * Keccak256 hash the inputs with added ; delimiter in between
   * - e.g. hasher(['address', '0x123'], ['uint256', 67])
   * - Includes contract address and chain id
   */
  private hasher(...typeValuePairs: [string, string | number][]) {
    const types: string[] = []
    const values: Array<string | number> = []
    typeValuePairs.forEach(([type, value], index) => {
      types.push(type)
      values.push(value)
      types.push('string')
      values.push(';')
    })
    // Contract address and chain id are common
    types.push('address')
    values.push(this.contractAddress)
    types.push('string')
    values.push(';')
    types.push('uint256')
    values.push(this.chainId)
    return ethers.keccak256(ethers.solidityPacked(types, values))
  }
}
