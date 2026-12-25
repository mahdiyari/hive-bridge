import { ChainName, ChainService } from '@/types/chain.types'
import { Signatures } from './Signatures'

export class Wrap {
  public data: {
    chainName: ChainName
    symbol: 'HIVE' | 'HBD'
    address: string
    amount: number
    trxId: string
    opInTrx: number
    contract: string
    username: string
  }
  public chainInstance: ChainService
  public signatures = new Signatures()
  public timestamp: number
  public msgHash: string

  constructor(
    chainName: ChainName,
    symbol: 'HIVE' | 'HBD',
    chainInstance: ChainService,
    address: string,
    amount: number,
    trxId: string,
    opInTrx: number,
    username: string,
    msgHash: string,
    timestamp: number
  ) {
    this.data = {
      chainName,
      symbol,
      address,
      amount,
      trxId,
      opInTrx,
      contract: chainInstance.contractAddress,
      username,
    }
    this.chainInstance = chainInstance
    this.msgHash = msgHash
    this.timestamp = timestamp
  }
}
