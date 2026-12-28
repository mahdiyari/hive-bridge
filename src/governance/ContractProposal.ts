import { ChainService } from '@/types/chain.types'
import { ContractArgs } from '@/types/governance.types'
import { logger } from '@/utils/logger'
import { getOnlyKey, Proposal, ProposalEnd, Start } from './Proposal'

/** Everyone can send it to the contract, which checks all of it again */
export class ContractProposal extends Proposal {
  private msgHash?: string

  constructor(start: Start, private readonly chain: ChainService) {
    super(start)
  }

  get threshold() {
    return this.chain.multisigThreshold
  }

  async prepare() {
    const { method, target, createdAt } = this.start
    const signers = await this.chain.getSigners()
    this.signatures.prune(signers)
    this.findVoters(signers)
    if (this.voters.length === 0) {
      return ''
    }
    // A pause is signed without any request, so nothing can delay it
    if (this.msgHash || method !== 'pause') {
      const last = await this.chain.getLastProposal(method, target)
      if (last >= createdAt) {
        throw new ProposalEnd(
          last === createdAt ? 'executed' : 'a newer one is already executed'
        )
      }
    }
    if (!this.msgHash) {
      this.args = await this.getArgs(signers)
      this.msgHash = this.chain.hashProposal(method, createdAt, this.args)
    }
  }

  /** An error is tried again, because the list can be a minute old */
  private async getArgs(signers: [string, string][]): Promise<ContractArgs> {
    const { proposalKey, method, target } = this.start
    if (method === 'update-threshold') {
      return [Number(target)]
    }
    if (method === 'pause' || method === 'unpause') {
      // Also a pause during a pause, because it stops the older votes for the end. And
      // signatures for an end without a pause are useless after the next pause starts
      return []
    }
    if (method === 'remove-signer') {
      if (!signers.some(([name]) => name === target)) {
        throw new Error(`${target} is not a signer of the contract`)
      }
      return [target]
    }
    const address = this.chain.toAddress(await getOnlyKey(target))
    const owner = signers.find(([, signer]) => signer === address)?.[0]
    if (owner) {
      throw new Error(`the key of ${target} is already the one of ${owner}`)
    }
    this.replaces = signers.find(([name]) => name === target)?.[1]
    if (this.replaces) {
      logger.warning(
        `${proposalKey} replaces the key ${this.replaces} by ${address}. A thief of the Hive account can start this too, so ask ${target} outside of Hive before you vote`
      )
    }
    return [address, target]
  }

  sign() {
    return this.chain.signMsgHash(this.msgHash!)
  }

  async addSignature(operator: string, signature: string) {
    const { chain, msgHash, signatures } = this
    return msgHash && this.counts(operator)
      ? signatures.addForChain(chain, msgHash, operator, signature)
      : 'ignored'
  }

  async finish() {
    return 'ready, anyone can send it to the contract'
  }
}
