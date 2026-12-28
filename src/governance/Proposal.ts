import { addedChainServices } from '@/blockchain'
import { config } from '@/core/config'
import {
  ChainSymbolKey,
  ContractArgs,
  Method,
  ProposalKey,
} from '@/types/governance.types'
import {
  broadcast,
  buildAccountUpdate,
  getAccount,
  getTreasury,
  isHiveUsername,
} from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { Transaction } from 'hive-tx'
import { getContractArgs } from './contractArgs'
import { getHiveSigners, hiveMultisigThreshold } from '@/network/Operators'
import { SignatureResult, Signatures } from '@/core/Signatures'
import { messageList } from '@/network/messageList'

const treasury = config.hive.treasury

/** The request itself is wrong, so don't try again */
export class InvalidProposal extends Error {}

export class Proposal {
  private static readonly PROPOSAL_EXPIRY_DAYS = 1
  chain: ChainSymbolKey
  method: Method
  target: string
  blockNum: number
  createdAt: number
  signatures = new Signatures()
  /** What the operators sign - the transaction on Hive or the hash on other chains */
  trx?: Transaction
  msgHash?: string
  /** Empty on Hive */
  args: ContractArgs = []
  proposalKey: ProposalKey

  constructor(
    chain: ChainSymbolKey,
    method: Method,
    timestamp: number,
    blockNum: number,
    target: string
  ) {
    this.chain = chain
    this.method = method
    this.target = target
    this.blockNum = blockNum
    this.createdAt = timestamp
    this.proposalKey = `${chain}:${method}:${target}:${blockNum}`
  }

  /**
   * Build what will be signed
   * @throws InvalidProposal or RPC errors, which should be retried
   */
  async build() {
    if (this.chain === 'HIVE') {
      this.trx = await this.buildTransaction()
    } else {
      const service = addedChainServices[this.chain]
      this.args = await getContractArgs(service, this)
      this.msgHash = service.hashProposal(
        this.method,
        this.createdAt,
        this.args
      )
    }
  }

  /** Check periodically until the proposal is done or expired */
  watch() {
    const checkInterval = setInterval(async () => {
      try {
        if (this.isExpired() || (await this.isDone())) {
          return clearInterval(checkInterval)
        }
        this.signatures.prune(
          this.chain === 'HIVE'
            ? getHiveSigners()
            : await addedChainServices[this.chain].getSigners()
        )
      } catch (e) {
        logger.debug(`Failed to check ${this.proposalKey} (will retry):`, e)
      }
      if (!this.hasEnoughVotes()) {
        messageList.REQUEST_GOVERNANCE(this.proposalKey)
      } else {
        // The first broadcast failed or didn't make it into a block
        await this.broadcastOnHive()
      }
    }, 30_000)
  }

  /** The transaction replaces all the signers, not only the one of this proposal */
  private async buildTransaction() {
    const account = await getTreasury()
    // Every operator must start from the same signers
    if (this.isOutdated(account.last_account_update)) {
      throw new InvalidProposal('already executed or the signers have changed')
    }
    const { active } = account
    const isSigner = active.account_auths.some(([name]) => name === this.target)
    if (this.method === 'add-signer') {
      if (isSigner) {
        throw new InvalidProposal(`${this.target} is already a signer`)
      }
      if (!isHiveUsername(this.target) || !(await getAccount(this.target))) {
        throw new InvalidProposal(`account ${this.target} doesn't exist`)
      }
      active.account_auths.push([this.target, 1])
    } else if (this.method === 'remove-signer') {
      if (!isSigner) {
        throw new InvalidProposal(`${this.target} is not a signer`)
      }
      active.account_auths = active.account_auths.filter(
        ([name]) => name !== this.target
      )
    } else if (this.method === 'update-threshold') {
      active.weight_threshold = parseThreshold(this.target)
    } else {
      throw new InvalidProposal(`${this.method} is not supported on Hive`)
    }
    const sumWeights = active.account_auths.reduce((sum, [, w]) => sum + w, 0)
    if (active.weight_threshold > sumWeights) {
      throw new InvalidProposal(
        `threshold ${active.weight_threshold} is more than the ${sumWeights} signers`
      )
    }
    logger.info(
      `${
        this.proposalKey
      } sets the signers of ${treasury} to ${active.account_auths
        .map(([name]) => name)
        .join(', ')} with threshold ${active.weight_threshold}`
    )
    return buildAccountUpdate(treasury, active, account.memo_key, this.blockNum)
  }

  /** Verify the vote and add it - throws on RPC errors */
  async vote(operator: string, signature: string): Promise<SignatureResult> {
    const { chain, msgHash, trx, signatures } = this
    if (chain !== 'HIVE') {
      // The contract doesn't count it, because the others must be enough without them
      if (this.method === 'remove-signer' && operator === this.target) {
        return 'ignored'
      }
      const service = addedChainServices[chain]
      return msgHash
        ? signatures.addForChain(service, msgHash, operator, signature)
        : 'ignored'
    }
    if (!trx) {
      return 'ignored'
    }
    const { digest } = trx.digest()
    const result = signatures.addForHive(digest, operator, signature)
    if (result === 'added' && this.hasEnoughVotes()) {
      this.broadcastOnHive()
    }
    return result
  }

  isExpired(): boolean {
    return (
      Date.now() - this.createdAt >
      Proposal.PROPOSAL_EXPIRY_DAYS * 24 * 60 * 60 * 1000
    )
  }

  get requiredVotes() {
    if (this.method === 'pause') {
      return 1
    }
    if (this.chain === 'HIVE') {
      return hiveMultisigThreshold
    }
    const { multisigThreshold } = addedChainServices[this.chain]
    // The contract wants as many for a higher threshold as it asks for
    return this.method === 'update-threshold'
      ? Math.max(multisigThreshold, Number(this.target))
      : multisigThreshold
  }

  hasEnoughVotes(): boolean {
    return this.signatures.size >= this.requiredVotes
  }

  /** Executed or can't be executed anymore - throws on RPC errors */
  async isDone(): Promise<boolean> {
    if (this.chain === 'HIVE') {
      return this.isOutdated((await getTreasury()).last_account_update)
    }
    const service = addedChainServices[this.chain]
    const last = await service.getLastProposal(this.method, this.args)
    return last >= this.createdAt
  }

  /**
   * A new treasury update after the start means that this proposal is executed, or it
   * is based on old signers and would undo the update.
   * Hive sets last_account_update to the time of the block before the update
   */
  private isOutdated(lastAccountUpdate: string) {
    return new Date(lastAccountUpdate + '.000Z').getTime() >= this.createdAt
  }

  private async broadcastOnHive() {
    // broadcast happens every time a new signature is added after the threshold
    // could limit it to one run but no harm in re-trying just in case wasn't broadcasted
    if (!this.trx?.transaction) {
      return
    }
    try {
      if (await this.isDone()) {
        return
      }
      this.trx.transaction.signatures = this.signatures.onePerKey
      await broadcast(this.trx)
    } catch (e) {
      logger.warning(`Failed to broadcast ${this.proposalKey} (will retry):`, e)
    }
  }
}

/** Hive accepts 0 as threshold, which lets anyone spend, and reads -1 as 4294967295 */
export const parseThreshold = (target: string) => {
  const threshold = Number(target)
  if (!/^\d+$/.test(target) || threshold < 1 || threshold > 255) {
    throw new InvalidProposal(`bad threshold: ${JSON.stringify(target)}`)
  }
  return threshold
}
