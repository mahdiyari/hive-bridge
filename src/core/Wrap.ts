import { ethers } from 'ethers'
import { ChainService } from '@/types/chain.types'
import { TransferBody } from '@/types/hive.types'
import { Signatures } from './Signatures'

/** A deposit on Hive which the user can claim on another chain */
export class Wrap {
  /** What the user needs for the claim, besides the signatures */
  readonly data
  /** The operators sign this */
  readonly msgHash: string
  /** Time of the deposit in ms */
  readonly timestamp: number
  readonly signatures = new Signatures()

  /** @param amount Without decimals i.e. "1.123 HIVE" => 1123 */
  constructor(
    readonly chain: ChainService,
    address: string,
    amount: number,
    { trxId, opInTrx, from, timestamp }: TransferBody
  ) {
    this.data = {
      chainName: chain.name,
      symbol: chain.symbol,
      // Make sure the address is checksumed
      address: ethers.getAddress(address),
      amount,
      trxId,
      opInTrx,
      contract: chain.contractAddress,
      username: from,
    }
    this.msgHash = chain.hashWrapMsg(address, amount, trxId, opInTrx)
    this.timestamp = timestamp
  }

  /** Verify the signature and add it - throws on RPC errors */
  addSignature(operator: string, signature: string) {
    const { chain, msgHash } = this
    return this.signatures.addForChain(chain, msgHash, operator, signature)
  }
}
