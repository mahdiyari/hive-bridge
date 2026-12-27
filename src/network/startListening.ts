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
      const { trxHash: key, operators, signatures } = message.data
      const unwrap = pendingUnwraps.getUnwrap(key)
      if (unwrap) {
        await addSignatures(
          message,
          sender,
          operators,
          signatures,
          (operator, signature) => unwrap.addSignature(operator, signature)
        )
      }
    } else if (type === 'REQUEST_HIVE_SIGNATURES') {
      const { trxHash: key } = message.data
      const unwrap = pendingUnwraps.getUnwrap(key)
      if (unwrap) {
        messageList.HIVE_SIGNATURES(key, unwrap.signatures, sender.ws)
      }
    } else if (type === 'REQUEST_WRAP_SIGNATURES') {
      const { msgHash } = message.data
      const wrap = pendingWraps.getWrapByHash(msgHash)
      if (wrap) {
        messageList.WRAP_SIGNATURES(msgHash, wrap.signatures, sender.ws)
      }
    } else if (type === 'WRAP_SIGNATURES') {
      // Received ETH signatures from peers for pendingWraps
      const { msgHash, operators, signatures } = message.data
      const wrap = pendingWraps.getWrapByHash(msgHash)
      if (wrap) {
        await addSignatures(
          message,
          sender,
          operators,
          signatures,
          (operator, signature) => wrap.addSignature(operator, signature)
        )
      }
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
  // Checks are slow, and no version lists an operator twice
  if (
    operators.length !== signatures.length ||
    new Set(operators).size !== operators.length
  ) {
    return
  }
  let allAdded = true
  for (const [i, operator] of operators.entries()) {
    const result = await add(operator, signatures[i])
    if (result === 'invalid') {
      // Honest peers can have the signature of an old key, so go on with the others
      p2pNetwork.penalize(sender)
    }
    allAdded &&= result === 'added'
  }
  // beta.2 disconnects when the timestamp is more than maxAgeMs away from its clock
  const isFresh =
    Math.abs(Date.now() - message.timestamp) <
    config.network.message.maxAgeMs / 2
  // Peers would penalize us for an invalid one, and the ones we already had are not
  // checked. Who misses a signature because of that asks for it
  if (allAdded && isFresh && !message.private) {
    p2pNetwork.sendMessage(message, sender)
  }
}
