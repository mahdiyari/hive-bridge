import { ethers } from 'ethers'
import { config } from '@/core/config'
import { hiveService } from '@/blockchain/hive/HiveService'
import { ChainService } from '@/types/chain.types'
import { TransferBody } from '@/types/hive.types'
import { Rest } from '@/utils/time.utils'
import { Signatures } from './Signatures'

/** So the user has time for the claim after seeing the signatures */
const RESERVE = 60 * 60 * 1000 // 1 hour in ms

/** A mint can't be final before this. On Base it was 13 to 33 minutes */
const MIN_FINALITY = 10 * 60 * 1000

/** A deposit on Hive which the user can claim on another chain */
export class Wrap implements Rest {
  /** What the user needs for the claim, besides the signatures */
  readonly data
  /** The operators sign this */
  readonly msgHash: string
  /** Time of the deposit in ms */
  readonly timestamp: number
  /** We offer it until this time in ms */
  readonly expiresAt: number
  readonly signatures = new Signatures()
  restsUntil = 0
  delay = 0

  /** @param amount Without decimals i.e. "1.123 HIVE" => 1123 */
  constructor(
    readonly chain: ChainService,
    address: string,
    amount: number,
    { trxId, opInTrx, from, timestamp }: TransferBody
  ) {
    // From the Hive block, because all the operators must sign the same one
    const deadline = (timestamp + config.general.claimPeriod) / 1000
    this.data = {
      chainName: chain.name,
      symbol: chain.symbol,
      // Make sure the address is checksumed
      address: ethers.getAddress(address),
      amount,
      trxId,
      opInTrx,
      // Last second in which the contract accepts the claim
      deadline,
      contract: chain.contractAddress,
      username: from,
    }
    this.msgHash = chain.hashWrapMsg(address, amount, trxId, opInTrx, deadline)
    this.timestamp = timestamp
    this.expiresAt = deadline * 1000 - RESERVE
  }

  /** Otherwise it is useless to ask the contract about it */
  canBeFinal() {
    return hiveService.knownUntil > this.timestamp + MIN_FINALITY
  }

  /** By the time of Hive, because after a jump of our own clock all would be gone */
  isExpired() {
    return hiveService.knownUntil > this.expiresAt
  }

  /** Verify the signature and add it - throws on RPC errors */
  addSignature(operator: string, signature: string) {
    const { chain, msgHash } = this
    return this.signatures.addForChain(chain, msgHash, operator, signature)
  }
}
