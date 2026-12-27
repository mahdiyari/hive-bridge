import { ethers } from 'ethers'
import { callNode } from '@/utils/rpc.utils'

/** What we use of WrappedHive.sol */
export const wrappedHive = new ethers.Interface([
  'event Unwrap(address indexed messenger, uint256 amount, string username)',
  'event Wrap(address indexed recipient, uint256 amount, string trxId, uint32 opInTrx)',
  'function getAllSigners() view returns (tuple(string username, address addr)[])',
  'function multisigThreshold() view returns (uint8)',
  'function paused() view returns (bool)',
  'function nonceAddSigner() view returns (uint256)',
  'function nonceRemoveSigner() view returns (uint256)',
  'function nonceUpdateThreshold() view returns (uint256)',
  'function noncePause() view returns (uint256)',
  'function nonceUnpause() view returns (uint256)',
])

const EVENTS = ['Unwrap', 'Wrap'].map((e) => wrappedHive.getEvent(e)!.topicHash)

/** For a single block. Full of burns it has up to 40 MB and needs some seconds */
const BIG_ANSWER = { timeout: 15_000, maxContentLength: 100_000_000 }

/** The events of a contract in some blocks as one node shows them, which can be wrong */
export const getContractLogs = async (
  node: string,
  address: string,
  from: number,
  to: number,
  signal: AbortSignal
) => {
  // A bigger range is split after an error. With a silent node every split waits for the
  // time limit, and with the long one a first read could take hours
  const options = from === to ? { ...BIG_ANSWER, signal } : { signal }
  const [fromBlock, toBlock] = [from, to].map(ethers.toQuantity)
  const filter = { address, topics: [EVENTS], fromBlock, toBlock }
  const logs: any[] = await callNode(
    node,
    'eth_getLogs',
    [filter],
    options
  ).catch(async (e) => {
    if (from < to) {
      throw e
    }
    // Nodes return 10,000 to 20,000 events at most, but one block can have more. That
    // limit doesn't exist for the receipts, which have all the events of the block
    const receipts: any[] | null = await callNode(
      node,
      'eth_getBlockReceipts',
      [toBlock],
      options
    ).catch(() => null)
    if (!receipts) {
      throw e
    }
    return receipts
      .flatMap((receipt) => receipt.logs)
      .filter(
        (log) =>
          log.address.toLowerCase() === address.toLowerCase() &&
          EVENTS.includes(log.topics[0])
      )
  })
  return logs.map(toContractLog)
}

/** Only what we use, because the nodes must agree on all of it */
const toContractLog = (log: any) => {
  // It becomes the time of the payout, so all the operators need the same one
  if (!log.blockTimestamp) {
    throw new Error('its events have no blockTimestamp, update this node')
  }
  return {
    blockNum: ethers.getNumber(log.blockNumber),
    blockTime: ethers.getNumber(log.blockTimestamp),
    trx: log.transactionHash as string,
    logIndex: ethers.getNumber(log.logIndex),
    topics: log.topics as string[],
    data: log.data as string,
  }
}

export type ContractLog = ReturnType<typeof toContractLog>
