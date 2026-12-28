import { ContractArgs, Method } from './governance.types'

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
  /** Asks the contract, for a deposit from before claimsSince */
  askMinted(trxId: string, opInTrx: number): Promise<boolean>
  /** hasMinted() knows all the claims after this time. Infinity until the first read */
  claimsSince: number
  /**
   * @argument amount Amount without decimals i.e. "1.123 HIVE" => 1123
   * @argument deadline Last second for the claim, as a Unix time in seconds
   */
  hashWrapMsg(
    address: string,
    amount: number,
    trxId: string,
    opInTrx: number,
    deadline: number
  ): string
  signMsgHash(msgHash: string): Promise<string>
  isAddress(address: string): boolean
  toAddress(publicKey: string): string
  /** @argument startedAt Time of the Hive block with the start in ms */
  hashProposal(method: Method, startedAt: number, args: ContractArgs): string
  /** Returns undefined for a badly formatted signature */
  recoverSignature(
    msgHash: string,
    signature: string
  ): { signer: string; signature: string } | undefined
  /**
   * Start time in ms of the last executed one about the same signer, threshold or pause.
   * The contract refuses it and older ones
   */
  getLastProposal(method: Method, args: ContractArgs): Promise<number>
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
  /** Infinity until it is known */
  multisigThreshold: number
  /** As of the last poll, isPaused() asks now */
  paused?: boolean
  name: ChainName
  symbol: 'HIVE' | 'HBD'
}

type unwrapCallback = (detail: UnwrapEvent) => void

export interface UnwrapEvent {
  blockTime: number
  trx: string
  /** Position in the block - unique with trx */
  logIndex: number
  amount: bigint
  username: string
}

// Short name of the chains used in memo
export type ChainName = 'ETH'
