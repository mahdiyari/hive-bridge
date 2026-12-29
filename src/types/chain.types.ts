import type { Wrap } from '@/core/Wrap'
import { ContractArgs, Method } from './governance.types'

/**
 * All blockchain services (except HiveService) must satisfy this interface
 */
export interface ChainService {
  start(): void
  onUnwrap(cb: (event: UnwrapEvent) => void): void
  /** The contract is checked, and its signers and threshold are known */
  ready: Promise<void>
  /** Only what is finalized stays, but that is false for 13 to 33 minutes after the mint */
  hasMinted(
    trxId: string,
    opInTrx: number,
    block: 'latest' | 'finalized'
  ): Promise<boolean>
  /** By our gas key - throws if it isn't in a block some seconds later */
  mint(data: Wrap['data'], signatures: string[]): Promise<void>
  /**
   * @argument amount After the fee, without decimals i.e. "1.123 HIVE" => 1123
   * @argument deadline Last second for the mint, as a Unix time in seconds
   */
  hashWrapMsg(
    address: string,
    amount: number,
    trxId: string,
    opInTrx: number,
    deadline: number
  ): string
  /** By the active key of our operator */
  signMsgHash(msgHash: string): Promise<string>
  /** The mint can't be undone, so an address with a typo or a useless one is refused */
  isRecipient(address: string): boolean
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
  getLastProposal(method: Method, target: string): Promise<number>
  /** As of the last poll, undefined before the first one */
  signers?: [username: string, address: string][]
  /** The same, but waits for the first answer */
  getSigners(): Promise<[username: string, address: string][]>
  contractAddress: string
  /** The first Hive block for this contract */
  genesis: number
  /** Last time when the burns were read until a recent block */
  lastPolledAt: number
  /** Infinity until it is known */
  multisigThreshold: number
  /** As of the last poll */
  paused?: boolean
  name: ChainName
  symbol: 'HIVE' | 'HBD'
}

export interface UnwrapEvent {
  /** In seconds */
  blockTime: number
  /** Position in the list of the contract */
  index: number
  /** Who burned */
  messenger: string
  amount: bigint
  username: string
}

// Short name of the chains used in memo
export type ChainName = 'BASE'
