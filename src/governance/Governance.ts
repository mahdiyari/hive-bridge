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

const CHAINS = ['HIVE', ...Object.keys(addedChainServices)].join('|')

/**
 * The number is the block of the start transfer, or 0 in the start itself, e.g.
 * governance:HIVE:start:add-signer:mahdiyari:0
 * governance:BASEHIVE:vote:add-signer:mahdiyari:50000000
 * With threshold 1 every operator could do everything alone, so it is from 2 to 99
 */
const MEMO = new RegExp(
  `^governance:(${CHAINS}):(start|vote)` +
    ':((?:add|remove)-signer:[a-z0-9.-]{3,16}|(?:un)?pause:null' +
    '|update-threshold:(?:[2-9]|[1-9]\\d)):(\\d+)$'
)

const { username: USERNAME, activeKey: ACTIVE_KEY } = config.hive.operator

/** Changes of the signers, the threshold and the pause by the memos of the operators */
export class Governance {
  private readonly INTERVAL = 10_000
  /** Per sender and day, so nobody can keep the nodes busy, also not with a stolen key */
  private readonly MEMOS_PER_DAY = 100
  /** All of the last day, also the ones which have ended */
  readonly proposals: Map<ProposalKey, Proposal> = new Map()
  /** By sender and day */
  private readonly memoCounts: Map<string, number> = new Map()
  /** Who voted before the start came, because the Hive nodes didn't agree about it at once */
  private readonly early: Map<ProposalKey, Set<string>> = new Map()
  /** Of the next vote, so all of them have an order */
  private nextNumber = 0

  constructor() {
    setTimeout(() => this.processAll(), this.INTERVAL)
  }

  /**
   * Every transfer to the treasury comes here in the order of Hive. This makes no request
   * and doesn't look at who can vote, so every node remembers the same
   */
  addTransfer(transfer: TransferBody) {
    const { from, memo, timestamp } = transfer
    if (!memo.startsWith('governance:')) {
      return
    }
    const parts = memo.match(MEMO)
    // Count the expired ones too, otherwise a node would accept other memos after a restart
    const isTooMany = !!parts && !this.countMemo(from, timestamp)
    // Also a vote, because it is never older than its proposal
    if (isExpired(timestamp)) {
      return
    }
    const isOurs = !!ACTIVE_KEY && from === USERNAME
    // Our own pause always works on our node, also if a thief of our key sends many. But
    // all the nodes must count the same votes for the treasury
    const isDropped = isTooMany && (!isOurs || parts[1] === 'HIVE')
    const proposal =
      parts && !isDropped ? this.addVote(parts, transfer) : undefined
    // Only our own memo is worth a request at once, because everyone can send one
    if (!isOurs) {
      return
    }
    if (proposal && !proposal.hasEnded) {
      this.process(proposal)
      return
    }
    const reason = isDropped
      ? ': too many on this day'
      : proposal
      ? `: ${proposal.status}`
      : ' yet: it is wrong or we miss its start'
    logger.warning(`Your memo ${memo} does nothing${reason}`)
  }

  /** The start is a vote too. Returns undefined if we don't know the start yet */
  private addVote(
    [, chain, action, change, number]: string[],
    transfer: TransferBody
  ) {
    const { from, blockNum } = transfer
    const block = action === 'start' ? blockNum : Number(number)
    const key = `${chain}:${change}:${block}` as ProposalKey
    if (action === 'start' && !this.proposals.has(key)) {
      this.open(key, transfer)
    }
    const proposal = this.proposals.get(key)
    const senders = this.early.get(key) ?? new Set()
    senders.add(from)
    if (!proposal) {
      // Nobody can vote for a start in the future
      if (block <= blockNum) {
        this.early.set(key, senders)
      }
      return undefined
    }
    this.early.delete(key)
    for (const name of senders) {
      if (!proposal.memos.has(name)) {
        // The number is not from before the start, because now another proposal with
        // enough votes can be signed already
        proposal.memos.set(name, this.nextNumber++)
      }
    }
    return proposal
  }

  /** Returns false if the sender has sent too many on that day */
  private countMemo(from: string, timestamp: number) {
    const id = `${from}:${new Date(timestamp).toISOString().slice(0, 10)}`
    const count = (this.memoCounts.get(id) ?? 0) + 1
    this.memoCounts.set(id, count)
    return count <= this.MEMOS_PER_DAY
  }

  private open(proposalKey: ProposalKey, transfer: TransferBody) {
    const { blockNum, timestamp: createdAt } = transfer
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
