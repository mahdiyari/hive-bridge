import { isDeepStrictEqual } from 'node:util'
import { TransferBody } from '@/types/hive.types'
import { config, majority } from '@/core/config'
import { nodeName } from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { runWithRetry } from '@/utils/retry.utils'
import { NodeHistory, OVERLAP } from './NodeHistory'

/** The history is normally known until 1 to 2 minutes ago */
const MAX_DELAY = 5 * 60_000

/** A transfer to the treasury, also one with a governance memo */
interface Deposit {
  /** As the first node showed it */
  first: TransferBody
  /** What each node showed last. Equal ones are the same object */
  votes: Map<NodeHistory, TransferBody>
  /** The version which was handled, so there is never a second one */
  accepted?: TransferBody
}

/**
 * Follows the treasury on Hive. Every node is read alone, and more than half of all the
 * configured nodes decide, so a node which is down agrees with nobody:
 * - A deposit is accepted once, if they show it with the same content
 * - It is ignored if they still don't have it after OVERLAP
 * - A burn is paid if they show its memo, and not paid if they have the whole history
 *   without it
 * - Anything else is undecided. It waits for the missing nodes but holds back nothing
 */
export class HiveService {
  private readonly POLLING_INTERVAL = 5_000
  private readonly TREASURY = config.hive.treasury
  private readonly event = new EventTarget()
  private readonly nodes = config.hive.nodes.map(
    (node) => new NodeHistory(node)
  )
  private readonly majority = majority(config.hive.nodes)
  private readonly genesisBlock = config.hive.genesis
  /** The nodes know all the payouts after this time */
  // One more day because the payout of a burn can't be older than the burn, but
  // the age of a burn is only estimated from its block number
  readonly payoutsSince = Date.now() - config.general.wrapCutoff - 86_400_000
  /** The majority showed us all the transfers until this time */
  knownUntil = 0
  /** By transaction and position in it, like in the contract */
  private readonly deposits: Map<string, Deposit> = new Map()

  constructor() {
    if (!config.eth.testing && this.nodes.length < 3) {
      throw new Error('At least 3 Hive nodes are required')
    }
  }

  /** Start HiveService and begin polling for transfer history */
  public start() {
    // Every node has its own loop, so a slow or bad one can't delay the others
    this.nodes.forEach((node) => this.poll(node))
    setInterval(() => this.reportProblems(), 60_000)
  }

  /** Triggers on transfers to the bridge account with valid memo */
  public onTransfer(cb: (detail: TransferBody) => void | Promise<void>) {
    this.event.addEventListener('transfer', (e) => {
      const { detail } = e as CustomEvent<TransferBody>
      runWithRetry(`Transfer ${detail.trxId}:${detail.opInTrx}`, () =>
        cb(detail)
      )
    })
  }

  /** True if the treasury has an irreversible transfer with this memo */
  public hasPayout(memo: string) {
    return this.isMajority((node) => node.payoutMemos.has(memo))
  }

  /**
   * Check the history for a payout, no matter which transaction it was in
   * - throws when the answer isn't certain
   * @param until The history must be complete until this
   */
  public isPaid(memo: string, until: number) {
    if (this.hasPayout(memo)) {
      return true
    }
    // Also the last minutes, because someone can pay a burn by hand at any time
    const needed = Math.max(until, Date.now() - MAX_DELAY)
    const isUnpaid = this.isMajority(
      (node) => node.knownUntil >= needed && !node.payoutMemos.has(memo)
    )
    if (!isUnpaid) {
      throw new Error(`The Hive nodes can't tell yet if ${memo} is paid`)
    }
    return false
  }

  private isMajority(test: (node: NodeHistory) => boolean) {
    return this.nodes.filter(test).length >= this.majority
  }

  private async poll(node: NodeHistory) {
    try {
      await node.read(this.payoutsSince, (transfer) =>
        this.addTransfer(node, transfer)
      )
      node.error = ''
    } catch (e) {
      node.error = (e as Error).message
      logger.debug(`Failed to read ${nodeName(node.node)}:`, node.error)
    }
    this.countVotes()
    setTimeout(() => this.poll(node), this.POLLING_INTERVAL)
  }

  private addTransfer(node: NodeHistory, transfer: TransferBody) {
    if (transfer.from === this.TREASURY) {
      node.payoutMemos.add(transfer.memo)
      return
    }
    if (transfer.blockNum < this.genesisBlock) {
      return
    }
    const id = `${transfer.trxId}:${transfer.opInTrx}`
    let deposit = this.deposits.get(id)
    if (!deposit) {
      // It is already accepted, or most nodes don't have it
      if (transfer.timestamp <= this.settledUntil) {
        return
      }
      deposit = { first: transfer, votes: new Map() }
      this.deposits.set(id, deposit)
    }
    const { votes } = deposit
    const same = [...votes.values()].find((v) => isDeepStrictEqual(v, transfer))
    votes.set(node, same ?? transfer)
  }

  /** The late servers had their time too, so nothing new comes from before this */
  private get settledUntil() {
    return Math.max(this.payoutsSince, this.knownUntil - OVERLAP)
  }

  /** Accept the deposits which the majority shows and forget the settled ones */
  private countVotes() {
    const times = this.nodes.map(({ knownUntil }) => knownUntil)
    this.knownUntil = times.sort((a, b) => b - a)[this.majority - 1]
    const accepted: TransferBody[] = []
    const ignored: Deposit[] = []
    for (const [id, deposit] of this.deposits) {
      if (!deposit.accepted) {
        deposit.accepted = this.getAgreed(deposit)
        if (deposit.accepted) {
          accepted.push(deposit.accepted)
        } else if (this.isMissing(deposit)) {
          this.deposits.delete(id)
          ignored.push(deposit)
        }
      } else if (deposit.accepted.timestamp <= this.settledUntil) {
        // Not earlier, because the nodes show it again until then
        this.deposits.delete(id)
      }
    }
    // Governance needs the start of a proposal before its votes
    for (const detail of accepted.sort(compare)) {
      this.event.dispatchEvent(new CustomEvent('transfer', { detail }))
    }
    if (ignored.length > 0) {
      const [{ first, votes }] = ignored
      logger.warning(
        `Ignored ${ignored.length} transfers to ${this.TREASURY} which most Hive nodes don't have. Check on a block explorer if ${first.trxId} is real, it is only on:`,
        [...votes.keys()].map(({ node }) => nodeName(node)).join(', ')
      )
    }
  }

  /** The version which the majority shows, once they know everything before it too */
  private getAgreed({ votes }: Deposit) {
    return [...votes.values()].find(
      (transfer) =>
        transfer.timestamp <= this.knownUntil &&
        this.isMajority((node) => votes.get(node) === transfer)
    )
  }

  /** True if the majority doesn't have it, and not only because of late servers */
  private isMissing({ first, votes }: Deposit) {
    return this.isMajority(
      (node) =>
        node.knownUntil - OVERLAP >= first.timestamp && !votes.has(node)
    )
  }

  /** Tell the operator what waits and which nodes can be the reason */
  private reportProblems() {
    const undecided = [...this.deposits.values()].filter(
      ({ first, accepted }) => !accepted && first.timestamp <= this.settledUntil
    )
    let problem
    if (Date.now() - this.knownUntil > MAX_DELAY) {
      problem = 'Deposits and payouts wait because most Hive nodes are not working'
    } else if (undecided.length > 0) {
      problem = `${undecided.length} transfers wait because the Hive nodes don't agree, e.g. ${undecided[0].first.trxId}`
    } else {
      return
    }
    const states = this.nodes.map(({ node, error, knownUntil }) => {
      const time = new Date(knownUntil).toISOString()
      return `${nodeName(node)}: ${error || `has the history until ${time}`}`
    })
    logger.warning(
      `${problem}. If this stays, replace the bad ones in HIVE_NODES:`,
      states.join(', ')
    )
  }
}

/** The order in the chain */
const compare = (a: TransferBody, b: TransferBody) =>
  a.blockNum - b.blockNum ||
  a.trxInBlock - b.trxInBlock ||
  a.opInTrx - b.opInTrx

export const hiveService = new HiveService()
