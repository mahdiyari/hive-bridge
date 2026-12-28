import { isDeepStrictEqual } from 'node:util'
import { TransferBody } from '@/types/hive.types'
import { config, majority } from '@/core/config'
import { logger } from '@/utils/logger'
import { nodeName } from '@/utils/rpc.utils'
import { NodeHistory, OVERLAP } from './NodeHistory'

/** The history is normally known until 1 to 2 minutes ago */
const MAX_DELAY = 5 * 60_000

/** A transfer to the treasury, also one with a governance memo */
interface Deposit {
  /** As the first node showed it */
  first: TransferBody
  /** What each node showed last. Equal ones are the same object */
  votes: Map<NodeHistory, TransferBody>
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
  /** Transfers which only one node shows. An honest one has only some from the last minutes */
  private readonly MAX_ALONE = 100_000
  private readonly TREASURY = config.hive.treasury
  private readonly listeners: ((transfer: TransferBody) => unknown)[] = []
  private readonly nodes = config.hive.nodes.map(
    (node) => new NodeHistory(node)
  )
  private readonly majority = majority(config.hive.nodes)
  /** The nodes know all the transfers after this time */
  readonly payoutsSince = Date.now() - config.general.historyDepth
  /** The majority showed us all the transfers until this time */
  knownUntil = 0
  /** Undecided ones, by transaction and position in it, like in the contract */
  private readonly deposits: Map<string, Deposit> = new Map()
  /** Never accepted again, even if a node shows another time. 200,000 ids take 30 MB */
  private readonly accepted: Set<string> = new Set()

  /** Start HiveService and begin polling for transfer history */
  public start() {
    // Every node has its own loop, so a slow or bad one can't delay the others
    this.nodes.forEach((node) => this.poll(node))
    setInterval(() => this.reportProblems(), 60_000)
  }

  /** Triggers once on every accepted transfer to the treasury, with any memo */
  public onTransfer(cb: (transfer: TransferBody) => unknown) {
    this.listeners.push(async (transfer) => {
      try {
        await cb(transfer)
      } catch (e) {
        // Only a bug can do this. If it stopped the node, every start would end here again
        const { trxId, opInTrx } = transfer
        logger.error(`Failed to handle the transfer ${trxId}:${opInTrx}:`, e)
      }
    })
  }

  /** The majority showed us the last minutes */
  get isUpToDate() {
    return Date.now() - this.knownUntil <= MAX_DELAY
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
      const error = new Error(
        `The Hive nodes can't tell yet if ${memo} is paid`
      )
      // Normal after a start, and many burns can wait. The log needs one line for each
      delete error.stack
      throw error
    }
    return false
  }

  private isMajority(test: (node: NodeHistory) => boolean) {
    return this.nodes.filter(test).length >= this.majority
  }

  private async poll(node: NodeHistory) {
    try {
      await node.read(this.payoutsSince, (transfers) => {
        transfers.forEach((transfer) => this.addTransfer(node, transfer))
        if (this.isEndless(node)) {
          throw new Error('endless history')
        }
      })
      node.error = ''
    } catch (e) {
      node.error = (e as Error).message
      logger.debug(`Failed to read ${nodeName(node.node)}:`, node.error)
    }
    if (this.isEndless(node)) {
      node.error = "invents transfers, so we don't read it anymore"
      logger.warning(
        `${nodeName(node.node)} ${node.error}. Replace it in HIVE_NODES`
      )
      return
    }
    this.countVotes()
    setTimeout(() => this.poll(node), this.POLLING_INTERVAL)
  }

  /**
   * A node could invent a history without an end and fill the memory. The real one can be
   * big too, but then the others show the same, so first wait until most of them are done
   */
  private isEndless(node: NodeHistory) {
    const others = this.nodes.filter((other) => other !== node)
    const done = others.filter((n) => Date.now() - n.knownUntil <= MAX_DELAY)
    if (done.length < this.majority) {
      return false
    }
    const deposits = [...this.deposits.values()].filter(
      ({ votes }) => votes.size === 1 && votes.has(node)
    )
    const payouts = Math.max(...others.map((n) => n.payoutMemos.size))
    const alone = deposits.length + node.payoutMemos.size - payouts
    return alone > this.MAX_ALONE
  }

  private addTransfer(node: NodeHistory, transfer: TransferBody) {
    if (transfer.from === this.TREASURY) {
      node.payoutMemos.add(transfer.memo)
      return
    }
    const id = `${transfer.trxId}:${transfer.opInTrx}`
    if (transfer.to !== this.TREASURY || this.accepted.has(id)) {
      return
    }
    let deposit = this.deposits.get(id)
    if (!deposit) {
      // Most nodes don't have it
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

  /** Accept the deposits which the majority shows and forget the ones it doesn't have */
  private countVotes() {
    const times = this.nodes.map(({ knownUntil }) => knownUntil)
    this.knownUntil = times.sort((a, b) => b - a)[this.majority - 1]
    const accepted: TransferBody[] = []
    const ignored: Deposit[] = []
    for (const [id, deposit] of this.deposits) {
      const transfer = this.getAgreed(deposit)
      if (transfer) {
        this.accepted.add(id)
        accepted.push(transfer)
      } else if (this.isMissing(deposit)) {
        ignored.push(deposit)
      } else {
        continue
      }
      this.deposits.delete(id)
    }
    // Governance needs the start of a proposal before its votes
    for (const transfer of accepted.sort(compare)) {
      this.listeners.forEach((listener) => listener(transfer))
    }
    if (ignored.length > 0) {
      const [{ first, votes }] = ignored
      logger.warning(
        `Ignored ${ignored.length} transfers to ${this.TREASURY} which most Hive nodes don't have. Look up ${first.trxId} on a block explorer. If it is real, restart this node within 30 days after the transfer to read it again. Only these nodes have it:`,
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
      (node) => node.knownUntil - OVERLAP >= first.timestamp && !votes.has(node)
    )
  }

  /** Tell the operator what waits and which nodes can be the reason */
  private reportProblems() {
    const undecided = [...this.deposits.values()].filter(
      ({ first }) => first.timestamp <= this.settledUntil
    )
    let problem
    if (!this.isUpToDate) {
      problem =
        "Deposits and payouts wait because most Hive nodes didn't show us the last minutes yet"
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
      `${problem}. If this stays, replace the bad ones in HIVE_NODES or correct the clock of this server:`,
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
