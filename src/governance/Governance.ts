import { addedChainServices } from '@/blockchain'
import { HiveService } from '@/blockchain/hive/HiveService'
import { config } from '@/core/config'
import { operators } from '@/network/Operators'
import { TransferBody } from '@/types/hive.types'
import { logger } from '@/utils/logger'
import { PrivateKey } from 'hive-tx'
import { InvalidProposal, Proposal } from './Proposal'
import { ChainSymbolKey, Method, ProposalKey } from '@/types/governance.types'
import { messageList } from '@/network/messageList'

const methods: Method[] = [
  'add-signer',
  'remove-signer',
  'update-threshold',
  'pause',
  'unpause',
]

type ProposalAction = 'start' | 'vote'

const proposalActions: ProposalAction[] = ['start', 'vote']
const chains = [...Object.keys(addedChainServices), 'HIVE']

export const proposals: Map<ProposalKey, Proposal> = new Map()

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

export class Governance {
  private readonly CLEANUP_INTERVAL_MINUTES = 10
  private readonly STALE_ACTION_DAYS = 1

  private isOperator = USERNAME && ACTIVE_KEY ? true : false
  /** Handles the memos one by one, because a vote needs the proposal before it */
  private queue: Promise<unknown> = Promise.resolve()
  /** Started proposals which are invalid or already done */
  private readonly rejected: Set<ProposalKey> = new Set()

  constructor(hive: HiveService) {
    setInterval(
      () => this.cleanupExpiredProposals(),
      this.CLEANUP_INTERVAL_MINUTES * 60 * 1000
    )

    hive.onTransfer((transfer) => {
      const result = this.queue.then(() => this.handleTransfer(transfer))
      this.queue = result.catch(() => {})
      // If this throws then it is called again later
      return result
    })
  }

  private async handleTransfer(transfer: TransferBody) {
    // Is sender an operator?
    if (!operators.get(transfer.from)) {
      return
    }
    if (
      Date.now() - transfer.timestamp >
      this.STALE_ACTION_DAYS * 24 * 60 * 60 * 1000
    ) {
      return
    }
    // "governance:chain:start:method:target:nonce" - nonce is 0 for HIVE
    // "governance:chain:vote:method:target:blockNum" - blockNum of the start transfer
    // e.g. "governance:HIVE:start:add-signer:mahdiyari:0"
    // e.g. "governance:ETHHIVE:vote:add-signer:mahdiyari:50000000"
    // remove-signer on other chains accepts an address as the target too
    const memoParts = transfer.memo.split(':')
    if (memoParts.length !== 6 || memoParts[0] !== 'governance') {
      return
    }
    const chain = memoParts[1] as ChainSymbolKey
    const action = memoParts[2] as ProposalAction
    const method = memoParts[3] as Method
    const target = memoParts[4]
    // It is nonce when action = start and blockNum when vote
    const nonceOrBlockNum = Number(memoParts[5])
    if (
      !chains.includes(chain) ||
      !proposalActions.includes(action) ||
      !methods.includes(method) ||
      isNaN(nonceOrBlockNum)
    ) {
      return
    }
    const blockNum = action === 'start' ? transfer.blockNum : nonceOrBlockNum
    // Otherwise the pause of an old contract would also be signed for the new one, which
    // starts with the same nonces
    if (chain !== 'HIVE' && blockNum < addedChainServices[chain].genesis) {
      return
    }
    const proposalKey: ProposalKey = `${chain}:${method}:${target}:${blockNum}`
    let proposal = proposals.get(proposalKey)
    if (action === 'start' && !proposal) {
      proposal = await this.startProposal(
        new Proposal(
          chain,
          method,
          transfer.timestamp,
          transfer.blockNum,
          target,
          nonceOrBlockNum
        )
      )
    }
    // Starting a proposal is also a vote. Sign only if this is from our operator
    if (!this.isOperator || USERNAME !== transfer.from) {
      return
    }
    if (proposal) {
      await this.signProposal(proposal)
    } else if (!this.rejected.has(proposalKey)) {
      throw new Error(`Got a vote for unknown proposal ${proposalKey}`)
    }
  }

  /** Returns undefined if the proposal is invalid or done - throws on RPC errors */
  private async startProposal(proposal: Proposal) {
    const { chain, method, target, nonce, proposalKey } = proposal
    try {
      if (method === 'pause' || method === 'unpause') {
        if (target !== 'null') {
          throw new InvalidProposal(
            'target must be "null" for pause and unpause'
          )
        }
      }
      // skip already executed proposals on chains
      const currentNonce =
        chain === 'HIVE' ? 0 : await addedChainServices[chain].getNonce(method)
      if (currentNonce !== nonce) {
        throw new InvalidProposal(`nonce must be ${currentNonce}`)
      }
      await proposal.build()
    } catch (e) {
      if (!(e instanceof InvalidProposal)) {
        throw e
      }
      logger.warning(`Ignored proposal ${proposalKey}: ${e.message}`)
      this.rejected.add(proposalKey)
      return undefined
    }
    proposals.set(proposalKey, proposal)
    proposal.watch()
    logger.info(`Started proposal: ${proposalKey}`)
    // Get the votes which were shared before we knew this proposal
    messageList.REQUEST_GOVERNANCE(proposalKey)
    return proposal
  }

  private async submitVote(proposal: Proposal, signature: string) {
    const proposalKey: ProposalKey = proposal.proposalKey
    if ((await proposal.vote(USERNAME!, signature)) !== 'added') {
      logger.warning(
        `Your vote was not counted, already voted or your key is not a signer: ${proposalKey}`
      )
      return
    }
    messageList.GOVERNANCE({
      operator: USERNAME!,
      proposalKey,
      signature,
    })
    logger.info(`You voted on proposal:`, proposalKey)
  }

  private async signProposal(proposal: Proposal) {
    if (!USERNAME || !ACTIVE_KEY) {
      return
    }
    // Two proposals with the same old signers undo each other, and a signed one can be
    // broadcasted by anyone. If operators sign only one then only one can pass
    const others = [...proposals.values()].filter(
      (p) =>
        p !== proposal &&
        p.chain === 'HIVE' &&
        p.signatures.has(USERNAME) &&
        !p.isExpired()
    )
    for (const other of proposal.chain === 'HIVE' ? others : []) {
      if (!(await other.isDone())) {
        logger.warning(
          `Not signing ${proposal.proposalKey} because you signed ${other.proposalKey}. Vote again after that is executed or a day old`
        )
        return
      }
    }
    // After the check above: if the other one is executed then this one is outdated
    if (proposal.isExpired() || (await proposal.isDone())) {
      return
    }
    let signature
    if (proposal.chain === 'HIVE') {
      signature =
        proposal.trx &&
        PrivateKey.from(ACTIVE_KEY)
          .sign(proposal.trx.digest().digest)
          .customToString()
    } else {
      signature =
        proposal.msgHash &&
        (await addedChainServices[proposal.chain].signMsgHash(proposal.msgHash))
    }
    if (signature) {
      await this.submitVote(proposal, signature)
    }
  }

  private async cleanupExpiredProposals() {
    for (const [key, proposal] of proposals) {
      try {
        if (proposal.isExpired() || (await proposal.isDone())) {
          proposals.delete(key)
          this.rejected.add(key)
          logger.info(`Cleaned up done or expired proposal: ${key}`)
        }
      } catch (e) {
        logger.debug(`Failed to check ${key} (will retry):`, e)
      }
    }
  }
}
