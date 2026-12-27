import { Method } from './governance.types'

/**
 * All blockchain services (except HiveService) must satisfy this interface
 */
export interface ChainService {
  start(): void
  onUnwrap(cb: unwrapCallback): void
  /**
   * Waits for the first read, so the signers and the threshold are known after it.
   * Still false for some time after the claim
   */
  hasMinted(trxId: string, opInTrx: number): Promise<boolean>
  /** All the claims after this time are known. Infinity until the first read */
  claimsSince: number
  /** @argument amount Amount without decimals i.e. "1.123 HIVE" => 1123 */
  hashWrapMsg(
    address: string,
    amount: number,
    trxId: string,
    opInTrx: number
  ): string
  signMsgHash(msgHash: string): Promise<string>
  isAddress(address: string): boolean
  toAddress(publicKey: string): string
  hashUpdateMultisigThresholdMsg(newThreshold: number, nonce: number): string
  hashAddSignerMsg(username: string, address: string, nonce: number): string
  hashRemoveSignerMsg(address: string, nonce: number): string
  hashPauseMsg(nonce: number): string
  hashUnPauseMsg(nonce: number): string
  /** Returns undefined for a badly formatted signature */
  recoverSignature(
    msgHash: string,
    signature: string
  ): { signer: string; signature: string } | undefined
  getNonce(method: Method): Promise<number>
  isPaused(): Promise<boolean>
  /** As of the last poll */
  getSigners(): Promise<[username: string, address: string][]>
  /** Asks now, because a proposal which was rejected by an old list stays rejected */
  readSigners(): Promise<[username: string, address: string][]>
  contractAddress: string
  /** The first Hive block for this contract */
  genesis: number
  /** Last time when the events were read until a recent block */
  lastPolledAt: number
  /** Burns from this block have the log index in their id */
  logIndexFromBlock: number
  /** Infinity until it is known */
  multisigThreshold: number
  /** As of the last poll, isPaused() asks now */
  paused?: boolean
  name: ChainName
  symbol: 'HIVE' | 'HBD'
}

type unwrapCallback = (detail: UnwrapEvent) => void | Promise<void>

export interface UnwrapEvent {
  blockNum: number
  blockTime: number
  trx: string
  /** Position in the block - unique with trx */
  logIndex: number
  amount: bigint
  username: string
}

// Short name of the chains used in memo
export type ChainName = 'ETH'
