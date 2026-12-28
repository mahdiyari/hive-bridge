import { addedChainServices } from '@/blockchain'
import { config } from '@/core/config'
import { messageList } from '@/network/messageList'
import { ChainSymbolKey, Method, ProposalKey } from '@/types/governance.types'
import { TransferBody } from '@/types/hive.types'
import { NoCreditsError } from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { isNewReason, toReason } from '@/utils/reason.utils'
import { sleep } from '@/utils/time.utils'
import { ContractProposal } from './ContractProposal'
import { HiveProposal } from './HiveProposal'
import { isExpired, Proposal, ProposalEnd } from './Proposal'

/**
 * The number is the block of the start transfer, or 0 in the start itself, e.g.
 * governance:HIVE:start:add-signer:mahdiyari:0
 * governance:ETHHIVE:vote:add-signer:mahdiyari:50000000
 * With threshold 1 every operator could do everything alone, so it is from 2 to 99
 */
const MEMO = new RegExp(
  `^governance:(HIVE|${Object.keys(addedChainServices).join('|')}):(start|vote)` +
    ':((?:add|remove)-signer:[a-z0-9.-]{3,16}|(?:un)?pause:null' +
    '|update-threshold:(?:[2-9]|[1-9]\\d)):(\\d+)$'
)

const { username: USERNAME, activeKey: ACTIVE_KEY } = config.hive.operator

/** Changes of the signers, the threshold and the pause by the memos of the operators */
export class Governance {
  private readonly INTERVAL = 10_000
  /** Per sender, so nobody can keep the nodes busy with thousands of cheap memos */
  private readonly MAX_STARTS = 30
  /** All of the last day, also the ones which have ended */
  readonly proposals: Map<ProposalKey, Proposal> = new Map()
  private memoCount = 0

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  /**
   * Every transfer to the treasury comes here in the order of Hive. This makes no request
   * and doesn't look at who can vote, so every node remembers the same
   */
  addTransfer(transfer: TransferBody) {
    const { from, memo, blockNum, timestamp } = transfer
    // Also a vote, because it is never older than its proposal
    if (!memo.startsWith('governance:') || isExpired(timestamp)) {
      return
    }
    const [, chain, action, change, number] = memo.match(MEMO) ?? []
    const block = action === 'start' ? blockNum : Number(number)
    const key = `${chain}:${change}:${block}` as ProposalKey
    if (action === 'start' && !this.proposals.has(key)) {
      this.open(key, transfer)
    }
    const proposal = this.proposals.get(key)
    if (proposal && !proposal.memos.has(from)) {
      proposal.memos.set(from, this.memoCount++)
    }
    // Only our own memo is worth a request at once, because everyone can send one
    if (from !== USERNAME || !ACTIVE_KEY) {
      return
    }
    if (proposal && !proposal.hasEnded) {
      this.process(proposal)
    } else {
      const reason = proposal?.status ?? 'it is wrong or about nothing open'
      logger.warning(`Your memo ${memo} does nothing: ${reason}`)
    }
  }

  private open(proposalKey: ProposalKey, transfer: TransferBody) {
    const { from, blockNum, timestamp: createdAt } = transfer
    const started = [...this.proposals.values()].filter(
      ({ memos }) => memos.keys().next().value === from
    )
    // Our own pause always works on our node, also if a thief of our key starts many
    if (started.length >= this.MAX_STARTS && from !== USERNAME) {
      return
    }
    const parts = proposalKey.split(':') as [ChainSymbolKey, Method, string]
    const [chain, method, target] = parts
    const start = { proposalKey, chain, method, target, blockNum, createdAt }
    if (chain === 'HIVE') {
      this.proposals.set(proposalKey, new HiveProposal(start))
      // Otherwise the pause of an old contract would also be signed for the new one
    } else if (blockNum >= addedChainServices[chain].genesis) {
      const service = addedChainServices[chain]
      this.proposals.set(proposalKey, new ContractProposal(start, service))
    }
  }

  private async processAll() {
    for (const [key, proposal] of this.proposals) {
      if (isExpired(proposal.start.createdAt)) {
        this.proposals.delete(key)
        if (proposal.status && !proposal.hasEnded) {
          logger.info(`Proposal ${key} is a day old: ${proposal.status}`)
        }
      } else if (!proposal.hasEnded) {
        await this.process(proposal)
      }
    }
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  /** Do the next step and remember the result - never rejects */
  private async process(proposal: Proposal) {
    const result = await this.advance(proposal).catch((e: Error) => e)
    // The loop and our own memo can do it at the same time
    if (proposal.hasEnded) {
      return
    }
    const line = `Proposal ${proposal.start.proposalKey}: `
    const status = typeof result === 'string' ? result : toReason(result)
    proposal.hasEnded = result instanceof ProposalEnd
    proposal.needsCredits = result instanceof NoCreditsError
    if (typeof result === 'string' || proposal.hasEnded) {
      if (status !== proposal.status) {
        logger.info(line + status)
      }
    } else if (isNewReason(status, proposal.status)) {
      logger.warning(line + result.message)
    }
    proposal.status = status
  }

  /** Returns or throws the status */
  private async advance(proposal: Proposal) {
    const { memos, signatures } = proposal
    const { proposalKey } = proposal.start
    const obstacle = await proposal.prepare(this.proposals)
    if (obstacle !== undefined) {
      return obstacle
    }
    if (ACTIVE_KEY && memos.has(USERNAME!) && !signatures.has(USERNAME!)) {
      const signature = await proposal.sign(ACTIVE_KEY)
      // It doesn't count for our own removal, or if our key is not the one of a signer
      if ((await proposal.addSignature(USERNAME!, signature)) === 'added') {
        messageList.GOVERNANCE({ operator: USERNAME!, proposalKey, signature })
      }
    }
    if (signatures.size < proposal.requiredVotes) {
      const status = `has ${signatures.size} of ${proposal.requiredVotes} signatures`
      messageList.REQUEST_GOVERNANCE(proposalKey)
      // Peers drop more than 100 messages per second
      await sleep(50)
      return status
    }
    return proposal.finish()
  }
}

export const governance = new Governance()
