import { Signatures, SignatureResult } from '@/core/Signatures'
import {
  ChainSymbolKey,
  ContractArgs,
  Method,
  ProposalKey,
} from '@/types/governance.types'
import { getAccount } from '@/utils/hive.utils'

/** The proposal is over, for the reason in the message */
export class ProposalEnd extends Error {}

/** A proposal and its votes are valid for a day after the start, like in the contract */
export const isExpired = (startedAt: number) =>
  Date.now() - startedAt > 24 * 60 * 60 * 1000

export interface Start {
  proposalKey: ProposalKey
  chain: ChainSymbolKey
  method: Method
  target: string
  blockNum: number
  /** Time of the block in ms */
  createdAt: number
}

/** A change which the operators vote about with memos and then sign */
export abstract class Proposal {
  /** Everyone who sent a memo, also people who can't vote, and the number of that memo */
  readonly memos: Map<string, number> = new Map()
  /** The ones who can vote */
  voters: string[] = []
  readonly signatures = new Signatures()
  /** What it waits for or how it ended. Empty until a signer votes for it */
  status = ''
  hasEnded = false
  /** The treasury has too few resource credits for it */
  needsCredits = false
  args: ContractArgs = []
  /** The present address of an operator who gets a new one in the contract */
  replaces?: string
  /** Of the treasury or the contract - Infinity until it is known */
  abstract readonly threshold: number

  constructor(readonly start: Start) {}

  /**
   * Check it and build what is signed - throws ProposalEnd or RPC errors
   * @param all Another one can be in conflict, also one which comes while we wait
   * @returns Why it can't be signed yet
   */
  abstract prepare(all: Map<string, Proposal>): Promise<string | undefined>
  abstract sign(activeKey: string): Promise<string>
  /** Verify a signature and add it - throws on RPC errors */
  abstract addSignature(
    operator: string,
    signature: string
  ): Promise<SignatureResult>
  /** The next step after enough signatures. Returns the status */
  abstract finish(): Promise<string>

  /** The others must be enough without the one who is removed */
  counts(operator: string) {
    const { method, target } = this.start
    return method !== 'remove-signer' || operator !== target
  }

  get votes() {
    return this.voters.filter((name) => this.counts(name))
  }

  /** The same rules as in the contract. Hive has only the threshold, so the nodes add them */
  get requiredVotes() {
    const { method, target } = this.start
    // A higher one needs as many as it asks for, so it can be reached after this
    const next = method === 'update-threshold' ? Number(target) : 0
    return method === 'pause' ? 1 : Math.max(this.threshold, next)
  }

  protected findVoters(signers: [username: string, ...unknown[]][]) {
    const names = signers.map(([name]) => name)
    this.voters = [...this.memos.keys()].filter((name) => names.includes(name))
  }
}

/** Someone with another key or account in it could sign for two of the operators */
export const getOnlyKey = async (username: string) => {
  const active = (await getAccount(username))?.active
  if (active?.key_auths.length !== 1 || active.account_auths.length > 0) {
    throw new ProposalEnd(`${username} must have one key as active authority`)
  }
  return active.key_auths[0][0]
}
