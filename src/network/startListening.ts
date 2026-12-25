import { pendingUnwraps } from '../core/Unwraps'
import { p2pNetwork } from './P2PNetwork'
import { pendingWraps } from '../core/Wraps'
import { SignatureResult } from '../core/Signatures'
import { peers } from './Peers'
import { operators } from './Operators'
import { messageList } from './messageList'
import { sha256String } from '@/utils/p2p.utils'
import { verifyHiveSignature } from '@/utils/signature.utils'
import { config } from '@/core/config'
import { proposals } from '@/governance/Governance'
import { EventDetail } from '@/types/network.types'

/**
 * Messages about unknown items are dropped without waiting for the item:
 * every node asks its peers for the signatures when it learns about an item
 */
export const startListening = () => {
  p2pNetwork.onMessage(async (msg) => {
    const message = msg.data
    const { type } = message
    if (type === 'HEARTBEAT') {
      const { data } = message
      await addSignatures(msg, [data.operator], [data.signature], () =>
        validateHeartbeat(data)
      )
    } else if (type === 'HIVE_SIGNATURES') {
      // Received a Hive signature from peers for pendingUnwraps
      const { trxHash, operators, signatures } = message.data
      await addSignatures(msg, operators, signatures, (operator, signature) =>
        pendingUnwraps.addSignature(operator, trxHash, signature)
      )
    } else if (type === 'REQUEST_HIVE_SIGNATURES') {
      const ws = peers.getWS(msg.sender)
      if (ws) {
        messageList.HIVE_SIGNATURES({ trxHash: message.data.trxHash }, ws)
      }
    } else if (type === 'REQUEST_WRAP_SIGNATURES') {
      const ws = peers.getWS(msg.sender)
      if (ws) {
        messageList.WRAP_SIGNATURES({ msgHash: message.data.msgHash }, ws)
      }
    } else if (type === 'WRAP_SIGNATURES') {
      // Received ETH signatures from peers for pendingWraps
      const { msgHash, operators, signatures } = message.data
      await addSignatures(msg, operators, signatures, (operator, signature) =>
        pendingWraps.addSignature(msgHash, signature, operator)
      )
    } else if (type === 'GOVERNANCE') {
      const { proposalKey, operator, signature } = message.data
      const proposal = proposals.get(proposalKey)
      if (proposal) {
        await addSignatures(msg, [operator], [signature], () =>
          proposal.vote(operator, signature)
        )
      }
    } else if (type === 'REQUEST_GOVERNANCE') {
      const { proposalKey } = message.data
      const ws = peers.getWS(msg.sender)
      const proposal = proposals.get(proposalKey)
      if (ws && proposal) {
        for (const [operator, { signature }] of proposal.signatures) {
          messageList.GOVERNANCE({ operator, proposalKey, signature }, ws)
        }
      }
    }
  })
}

/** Add the signatures of a message and repeat it to other peers if it was useful */
const addSignatures = async (
  msg: EventDetail,
  operators: string[],
  signatures: string[],
  add: (
    operator: string,
    signature: string
  ) => SignatureResult | Promise<SignatureResult>
) => {
  if (operators.length !== signatures.length) {
    return
  }
  let added = false
  for (let i = 0; i < operators.length; i++) {
    const result = await add(operators[i], signatures[i])
    if (result === 'invalid') {
      p2pNetwork.penalize(msg.sender)
      return
    }
    added ||= result === 'added'
  }
  // Older versions disconnect from us when a message gets older than the limit on
  // the way, so stop repeating it earlier
  const isFresh =
    Date.now() - msg.data.timestamp < config.network.message.maxAgeMs / 2
  if (added && isFresh && !msg.data.private) {
    p2pNetwork.sendMessage(msg.data, msg.sender)
  }
}

interface Heartbeat {
  operator: string
  peerId: string
  timestamp: number
}
interface SignedHeartbeat extends Heartbeat {
  signature: string
}

const validateHeartbeat = (msg: SignedHeartbeat): SignatureResult => {
  const operator = operators.get(msg.operator)
  // Reject older than 8s messages and the ones already seen
  if (
    !operator ||
    msg.timestamp <= operator.lastHeartbeat ||
    Math.abs(Date.now() - msg.timestamp) > config.network.message.maxAgeMs
  ) {
    return 'ignored'
  }
  const rawMsg: Heartbeat = {
    operator: msg.operator,
    peerId: msg.peerId,
    timestamp: msg.timestamp,
  }
  const hash = <Uint8Array>sha256String(JSON.stringify(rawMsg), false)
  if (!verifyHiveSignature(msg.signature, hash, operator.publicKey)) {
    return 'invalid'
  }
  operator.lastHeartbeat = msg.timestamp
  operator.updateLastSeen()
  return 'added'
}
