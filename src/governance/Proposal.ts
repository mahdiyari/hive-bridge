import { addedChainServices } from '@/blockchain'
import { config } from '@/core/config'
import {
  ChainSymbolKey,
  ContractArgs,
  Method,
  ProposalKey,
} from '@/types/governance.types'
import {
  Account,
  broadcast,
  buildAccountUpdate,
  getAccount,
  getTreasury,
  hiveTime,
  isHiveUsername,
} from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { PrivateKey, Transaction } from 'hive-tx'
import { getContractArgs } from './contractArgs'
import { getHiveSigners, hiveMultisigThreshold } from '@/network/Operators'
import { SignatureResult, Signatures } from '@/core/Signatures'

const treasury = config.hive.treasury

/** The request itself is wrong, so don't try again */
export class InvalidProposal extends Error {}

const LIFETIME = 24 * 60 * 60 * 1000 // 1 day in ms, the same as in the contract

/** A proposal and the votes for it are valid for a day after its start */
export const isExpired = (startedAt: number) =>
  Date.now() - startedAt > LIFETIME

/** What the memo of the start says, and its block */
export interface Start {
  proposalKey: ProposalKey
  chain: ChainSymbolKey
  method: Method
  target: string
  blockNum: number
  /** Time of the block in ms */
  createdAt: number
}

export class Proposal {
  readonly signatures = new Signatures()
  /** What the operators sign - the transaction on Hive or the hash on other chains */
  trx?: Transaction
  msgHash?: string
  /** Empty on Hive */
  args: ContractArgs = []

  constructor(readonly start: Start) {}

  /**
   * Build what will be signed
   * @throws InvalidProposal or RPC errors, which should be retried
   */
  async build() {
    const { chain, method, createdAt } = this.start
    if (chain === 'HIVE') {
      this.trx = await this.buildTransaction()
    } else {
      const service = addedChainServices[chain]
      this.args = await getContractArgs(service, this.start)
      this.msgHash = service.hashProposal(method, createdAt, this.args)
    }
  }

  /** Who can vote now */
  async getSigners() {
    const { chain } = this.start
    return chain === 'HIVE'
      ? getHiveSigners()
      : addedChainServices[chain].getSigners()
  }

  /** Our vote */
  async sign() {
    const { chain } = this.start
    return chain === 'HIVE'
      ? PrivateKey.from(config.hive.operator.activeKey!)
          .sign(this.trx!.digest().digest)
          .customToString()
      : addedChainServices[chain].signMsgHash(this.msgHash!)
  }

  /** The transaction replaces all the signers, not only the one of this proposal */
  private async buildTransaction() {
    const { proposalKey, method, target, blockNum } = this.start
    const account = await getTreasury()
    // Every operator must start from the same signers
    if (this.isOutdated(account)) {
      throw new InvalidProposal('already executed or the signers have changed')
    }
    const { active } = account
    const isSigner = active.account_auths.some(([name]) => name === target)
    if (method === 'add-signer') {
      if (isSigner) {
        throw new InvalidProposal(`${target} is already a signer`)
      }
      if (!isHiveUsername(target) || !(await getAccount(target))) {
        throw new InvalidProposal(`account ${target} doesn't exist`)
      }
      active.account_auths.push([target, 1])
    } else if (method === 'remove-signer') {
      if (!isSigner) {
        throw new InvalidProposal(`${target} is not a signer`)
      }
      active.account_auths = active.account_auths.filter(
        ([name]) => name !== target
      )
    } else if (method === 'update-threshold') {
      active.weight_threshold = parseThreshold(target)
    } else {
      throw new InvalidProposal(`${method} is not supported on Hive`)
    }
    const sumWeights = active.account_auths.reduce((sum, [, w]) => sum + w, 0)
    if (active.weight_threshold > sumWeights) {
      throw new InvalidProposal(
        `threshold ${active.weight_threshold} is more than the ${sumWeights} signers`
      )
    }
    const names = active.account_auths.map(([name]) => name).join(', ')
    logger.info(
      `${proposalKey} sets the signers of ${treasury} to ${names} with threshold ${active.weight_threshold}`
    )
    return buildAccountUpdate(treasury, active, account.memo_key, blockNum)
  }

  /** Verify the vote and add it - throws on RPC errors */
  async vote(operator: string, signature: string): Promise<SignatureResult> {
    const { start, msgHash, trx, signatures } = this
    const { chain, method, target } = start
    if (chain === 'HIVE') {
      return signatures.addForHive(trx!.digest().digest, operator, signature)
    }
    // The contract doesn't count it, because the others must be enough without them
    if (method === 'remove-signer' && operator === target) {
      return 'ignored'
    }
    const service = addedChainServices[chain]
    return signatures.addForChain(service, msgHash!, operator, signature)
  }

  get requiredVotes() {
    const { chain, method, target } = this.start
    if (chain === 'HIVE') {
      return hiveMultisigThreshold
    }
    // The same rules as in the contract
    if (method === 'pause') {
      return 1
    }
    const { multisigThreshold } = addedChainServices[chain]
    // A higher threshold needs as many as it asks for
    return method === 'update-threshold'
      ? Math.max(multisigThreshold, Number(target))
      : multisigThreshold
  }

  /** Executed, too old, or based on an old treasury - throws on RPC errors */
  async isDone(): Promise<boolean> {
    const { chain, method, target, createdAt } = this.start
    if (isExpired(createdAt)) {
      return true
    }
    if (chain === 'HIVE') {
      return this.isOutdated(await getTreasury())
    }
    const service = addedChainServices[chain]
    return (await service.getLastProposal(method, target)) >= createdAt
  }

  /**
   * An update of the treasury after the start means that this proposal is executed, or it
   * is based on old signers and would undo the update.
   * Hive sets last_account_update to the time of the block before the update
   */
  private isOutdated({ last_account_update }: Account) {
    return hiveTime(last_account_update) >= this.start.createdAt
  }

  /** Send the change of the treasury - throws if the nodes refuse it */
  async broadcast() {
    const { trx, signatures } = this
    trx!.transaction!.signatures = signatures.onePerKey
    await broadcast(trx!)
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
