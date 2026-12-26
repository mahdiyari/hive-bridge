import { pendingUnwraps } from '../core/Unwraps'
import { p2pNetwork } from './P2PNetwork'
import { pendingWraps } from '../core/Wraps'
import { SignatureResult } from '../core/Signatures'
import { Peer } from './Peers'
import { validateHeartbeat } from './heartbeat'
import { messageList } from './messageList'
import { config } from '@/core/config'
import { proposals } from '@/governance/Governance'
import { FullMessage } from './zodSchemas'

/**
 * Messages about unknown items are dropped without waiting for the item:
 * every node asks its peers for the signatures when it learns about an item
 */
export const startListening = () => {
  p2pNetwork.onMessage(async (message, sender) => {
    const { type } = message
    if (type === 'HEARTBEAT') {
      const { data } = message
      await addSignatures(
        message,
        sender,
        [data.operator],
        [data.signature],
        () => validateHeartbeat(data)
      )
    } else if (type === 'HIVE_SIGNATURES') {
      // Received a Hive signature from peers for pendingUnwraps
      const { trxHash, operators, signatures } = message.data
      await addSignatures(
        message,
        sender,
        operators,
        signatures,
        (operator, signature) =>
          pendingUnwraps.addSignature(operator, trxHash, signature)
      )
    } else if (type === 'REQUEST_HIVE_SIGNATURES') {
      const { trxHash } = message.data
      const unwrap = pendingUnwraps.getUnwrap(trxHash)
      if (unwrap) {
        messageList.HIVE_SIGNATURES(trxHash, unwrap.signatures, sender.ws)
      }
    } else if (type === 'REQUEST_WRAP_SIGNATURES') {
      const wrap = pendingWraps.getWrapByHash(message.data.msgHash)
      if (wrap) {
        messageList.WRAP_SIGNATURES(wrap, sender.ws)
      }
    } else if (type === 'WRAP_SIGNATURES') {
      // Received ETH signatures from peers for pendingWraps
      const { msgHash, operators, signatures } = message.data
      await addSignatures(
        message,
        sender,
        operators,
        signatures,
        (operator, signature) =>
          pendingWraps.addSignature(msgHash, signature, operator)
      )
    } else if (type === 'GOVERNANCE') {
      const { proposalKey, operator, signature } = message.data
      const proposal = proposals.get(proposalKey)
      if (proposal) {
        await addSignatures(message, sender, [operator], [signature], () =>
          proposal.vote(operator, signature)
        )
      }
    } else if (type === 'REQUEST_GOVERNANCE') {
      const { proposalKey } = message.data
      const proposal = proposals.get(proposalKey)
      if (proposal) {
        for (const [operator, { signature }] of proposal.signatures) {
          messageList.GOVERNANCE(
            { operator, proposalKey, signature },
            sender.ws
          )
        }
      }
    }
  })
}

/** Add the signatures of a message and repeat it to other peers if it was useful */
const addSignatures = async (
  message: FullMessage,
  sender: Peer,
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
      p2pNetwork.penalize(sender)
      return
    }
    added ||= result === 'added'
  }
  // Older versions disconnect from us when a message gets older than the limit on
  // the way, so stop repeating it earlier
  const isFresh =
    Date.now() - message.timestamp < config.network.message.maxAgeMs / 2
  if (added && isFresh && !message.private) {
    p2pNetwork.sendMessage(message, sender)
  }
}
