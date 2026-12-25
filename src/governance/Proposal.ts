import { addedChainServices } from '@/blockchain'
import { config } from '@/core/config'
import { ChainSymbolKey, Method, ProposalKey } from '@/types/governance.types'
import { buildAccountUpdate, getAccount } from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { callRPC, Transaction } from 'hive-tx'
import { getChainMessageHash } from './msgHash'
import {
  getHiveSigners,
  hiveMultisigThreshold,
  operators,
} from '@/network/Operators'
import { SignatureResult, Signatures } from '@/core/Signatures'
import { verifyChainSignature } from '@/core/verifyChainSignature'
import { verifyHiveSignature } from '@/utils/signature.utils'
import { messageList } from '@/network/messageList'

const treasury = config.hive.treasury

export class Proposal {
  private static readonly PROPOSAL_EXPIRY_DAYS = 1
  chain: ChainSymbolKey
  method: Method
  target: string
  nonce: number
  blockNum: number
  createdAt: number
  signatures = new Signatures()
  /** What the operators sign - the transaction on Hive or the hash on other chains */
  trx?: Transaction
  msgHash?: string
  proposalKey: ProposalKey

  constructor(
    chain: ChainSymbolKey,
    method: Method,
    timestamp: number,
    blockNum: number,
    target: string,
    nonce: number
  ) {
    this.chain = chain
    this.method = method
    this.target = target
    this.nonce = nonce
    this.blockNum = blockNum
    this.createdAt = timestamp
    this.proposalKey = `${chain}:${method}:${target}:${blockNum}`
  }

  /** Build what will be signed - throws on RPC errors to be retried by the caller */
  async build() {
    if (this.chain === 'HIVE') {
      if (this.method === 'add-signer') {
        await this.buildAddSigner(this.target, this.blockNum)
      } else if (this.method === 'remove-signer') {
        await this.buildRemoveSigner(this.target, this.blockNum)
      } else if (this.method === 'update-threshold') {
        await this.buildUpdateThreshold(Number(this.target), this.blockNum)
      }
    } else {
      this.msgHash = await getChainMessageHash(
        addedChainServices[this.chain],
        this
      )
    }
  }

  /** Check periodically until the proposal is done or expired */
  watch() {
    const checkInterval = setInterval(async () => {
      if (this.isExpired() || (await this.isDone())) {
        return clearInterval(checkInterval)
      }
      await this.pruneSignatures()
      if (!this.hasEnoughVotes()) {
        messageList.REQUEST_GOVERNANCE(this.proposalKey)
      } else if (this.chain === 'HIVE') {
        // The first broadcast failed or didn't make it into a block
        this.broadcastOnHive()
      }
    }, 30_000)
  }

  private async buildAddSigner(username: string, blockNum: number) {
    const account = await getAccount(treasury)
    if (!account) {
      return
    }
    const activeAuths = account.active
    let alreadyAdded = false
    for (const [user] of activeAuths.account_auths) {
      if (user === username) {
        alreadyAdded = true
      }
    }
    if (!alreadyAdded) {
      activeAuths.account_auths.push([username, 1])
    }
    activeAuths.account_auths.sort((a: any, b: any) => a[0].localeCompare(b[0]))
    this.trx = await buildAccountUpdate(
      treasury,
      activeAuths,
      account.memo_key,
      blockNum
    )
  }

  private async buildRemoveSigner(username: string, blockNum: number) {
    const account = await getAccount(treasury)
    if (!account) {
      return
    }
    const activeAuths = account.active
    let sumWeights = 0
    let tempSigners: [string, number][] = []
    for (const value of activeAuths.account_auths) {
      if (value[0] !== username) {
        tempSigners.push(value)
        sumWeights += value[1]
      }
    }
    if (sumWeights < activeAuths.weight_threshold) {
      logger.warning(
        'Skipped removing signer because sum_weights < weight_threshold'
      )
      return
    }
    activeAuths.account_auths = tempSigners
    activeAuths.account_auths.sort((a: any, b: any) => a[0].localeCompare(b[0]))
    this.trx = await buildAccountUpdate(
      treasury,
      activeAuths,
      account.memo_key,
      blockNum
    )
  }

  private async buildUpdateThreshold(newThreshold: number, blockNum: number) {
    const account = await getAccount(treasury)
    if (!account) {
      return
    }
    const activeAuths = account.active
    let sumWeights = 0
    for (const value of activeAuths.account_auths) {
      sumWeights += value[1]
    }
    if (newThreshold > sumWeights) {
      logger.warning(
        'Skipped updating multiSigThreshold because newThreshold > simWeights'
      )
      return
    }
    activeAuths.weight_threshold = newThreshold
    this.trx = await buildAccountUpdate(
      treasury,
      activeAuths,
      account.memo_key,
      blockNum
    )
  }

  /** Verify the vote and add it - throws on RPC errors */
  async vote(operator: string, signature: string): Promise<SignatureResult> {
    if (this.signatures.has(operator)) {
      return 'ignored'
    }
    if (this.chain !== 'HIVE') {
      if (!this.msgHash) {
        return 'ignored'
      }
      return verifyChainSignature(
        addedChainServices[this.chain],
        this.msgHash,
        signature,
        operator,
        this.signatures
      )
    }
    const signer = operators.get(operator)?.publicKey
    if (!this.trx || !signer) {
      return 'ignored'
    }
    const valid = verifyHiveSignature(
      signature,
      this.trx.digest().digest,
      signer
    )
    if (!valid) {
      return 'invalid'
    }
    this.signatures.set(operator, { signer, signature: valid })
    if (this.hasEnoughVotes()) {
      this.broadcastOnHive()
    }
    return 'added'
  }

  /** Only votes of the current signers count */
  private async pruneSignatures() {
    try {
      this.signatures.prune(
        this.chain === 'HIVE'
          ? getHiveSigners()
          : await addedChainServices[this.chain].getSigners()
      )
    } catch (e) {
      logger.debug('Failed to get the signers (will retry):', e)
    }
  }

  isExpired(): boolean {
    return (
      Date.now() - this.createdAt >
      Proposal.PROPOSAL_EXPIRY_DAYS * 24 * 60 * 60 * 1000
    )
  }

  hasEnoughVotes(): boolean {
    if (this.chain === 'HIVE') {
      return this.signatures.size >= hiveMultisigThreshold
    }
    if (this.chain === 'ETHHIVE') {
      return (
        this.signatures.size >= addedChainServices.ETHHIVE.multisigThreshold
      )
    }
    if (this.chain === 'ETHHBD') {
      return this.signatures.size >= addedChainServices.ETHHBD.multisigThreshold
    }
    return false
  }

  async isDone(): Promise<boolean> {
    try {
      if (this.chain === 'HIVE') {
        if (this.trx) {
          const trxId = this.trx.digest().txId
          const res = await callRPC('condenser_api.get_transaction', [trxId])
          if (res && res.transaction_id === trxId) {
            return true
          }
        }
      } else {
        const nonce = await addedChainServices[this.chain].getNonce(this.method)
        if (nonce > this.nonce) {
          return true
        }
      }
      return false
    } catch {
      // Can throw error if hive transaction is not found
      return false
    }
  }

  private broadcastOnHive() {
    // broadcast happens every time a new signature is added after the threshold
    // could limit it to one run but no harm in re-trying just in case wasn't broadcasted
    if (!this.trx?.transaction) {
      return
    }
    this.trx.transaction.signatures = this.signatures.list
    this.trx.broadcast().catch((e) => {
      logger.warning(`Hive rejected proposal ${this.proposalKey}:`, e)
    })
  }
}
