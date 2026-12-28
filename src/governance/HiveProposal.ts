import { getHiveSigners } from '@/network/Operators'
import {
  Authority,
  broadcast,
  buildAccountUpdate,
  getTreasury,
  hiveTime,
} from '@/utils/hive.utils'
import { PrivateKey, Transaction } from 'hive-tx'
import { getOnlyKey, Proposal, ProposalEnd } from './Proposal'

/** Last update of the treasury. For all of them, because a slow answer can be an old one */
let changedAt = 0

/**
 * It replaces all the signers of the treasury, and Hive accepts it from anyone as soon as
 * the present threshold signed it. So the nodes sign only
 * - after enough memos. They prove that the operators still have their keys, otherwise
 *   the ones after the change could be too few to ever change something again
 * - the first one with enough. The others are built on the same old signers and would
 *   undo it. Hive nodes which agree show the memos in the same order, also after a restart
 */
export class HiveProposal extends Proposal {
  threshold = Infinity
  private signersAfter = ''
  private trx?: Transaction

  async prepare(all: Map<string, Proposal>): Promise<string | undefined> {
    const { blockNum, createdAt } = this.start
    this.findVoters(getHiveSigners())
    // Before any request, because everyone can send thousands of memos
    if (this.voters.length === 0) {
      return ''
    }
    const { active, memo_key, last_account_update } = await getTreasury()
    const decidedAt = this.findDecision(active)
    // Hive writes the time of the block before the update
    const updatedAt = hiveTime(last_account_update)
    changedAt = Math.max(changedAt, updatedAt)
    if (changedAt >= createdAt) {
      throw new ProposalEnd(
        describe(active) === this.signersAfter
          ? 'executed'
          : 'too late, the treasury has changed after the start'
      )
    }
    // A change of the signers from before the last update would undo that one
    if (updatedAt < changedAt) {
      throw new Error('the Hive nodes show an old state of the treasury')
    }
    if (this.trx) {
      this.signatures.prune(getHiveSigners())
      return
    }
    const after = await this.change(active)
    this.signersAfter = describe(after)
    if (decidedAt === Infinity) {
      return `has ${this.votes.length} of ${this.requiredVotes} votes for ${this.signersAfter}`
    }
    const first = [...all.values()].find(
      (other) =>
        other instanceof HiveProposal &&
        !other.hasEnded &&
        other.findDecision(active) < decidedAt
    )
    if (first) {
      return `waits, ${first.start.proposalKey} had enough votes before it`
    }
    this.trx = await buildAccountUpdate(after, memo_key, blockNum)
    // The treasury can have changed during these requests, so look again before we sign
    return this.prepare(all)
  }

  /**
   * Counts the votes again, also for the API.
   * Returns the number of the memo after which they were enough
   */
  private findDecision({ account_auths, weight_threshold }: Authority) {
    this.findVoters(account_auths)
    this.threshold = weight_threshold
    const last = this.votes[this.requiredVotes - 1]
    return last ? this.memos.get(last)! : Infinity
  }

  private async change(active: Authority): Promise<Authority> {
    const { method, target } = this.start
    const threshold = Number(target)
    const others = active.account_auths.filter(([name]) => name !== target)
    const isSigner = others.length < active.account_auths.length
    if (
      method === 'update-threshold' &&
      threshold !== active.weight_threshold
    ) {
      return { ...active, weight_threshold: threshold }
    }
    if (method === 'remove-signer' && isSigner) {
      return { ...active, account_auths: others }
    }
    if (method !== 'add-signer' || isSigner) {
      throw new ProposalEnd('already done or not possible on the treasury')
    }
    const key = await getOnlyKey(target)
    // Our list can still have who was removed a minute ago
    if (getHiveSigners().some(([name, k]) => k === key && name !== target)) {
      throw new ProposalEnd(`${target} has the same key as another operator`)
    }
    return { ...active, account_auths: [...others, [target, 1]] }
  }

  async sign(activeKey: string) {
    const { digest } = this.trx!.digest()
    return PrivateKey.from(activeKey).sign(digest).customToString()
  }

  async addSignature(operator: string, signature: string) {
    const { trx, signatures } = this
    return trx && this.counts(operator)
      ? signatures.addForHive(trx.digest().digest, operator, signature)
      : 'ignored'
  }

  async finish() {
    this.trx!.transaction!.signatures = this.signatures.onePerKey
    await broadcast(this.trx!)
    return 'sent to Hive'
  }
}

const describe = ({ account_auths, weight_threshold }: Authority) => {
  const names = account_auths.map(([name]) => name).sort()
  return `the signers ${names.join(', ')} with threshold ${weight_threshold}`
}
