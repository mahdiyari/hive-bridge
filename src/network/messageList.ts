import { WebSocket } from 'ws'
import { Signatures } from '@/core/Signatures'
import { Wrap } from '@/core/Wrap'
import { ProposalKey } from '@/types/governance.types'
import { p2pNetwork } from './P2PNetwork'
import { Message } from './zodSchemas'

/** Without ws to all peers, and those repeat it unless it is private */
const send = (message: Message, ws?: WebSocket) =>
  ws ? p2pNetwork.wsSend(ws, message) : p2pNetwork.sendMessage(message)

/** Messages about the signatures of the operators */
export const messageList = {
  /** Ask for signatures for an unwrap */
  REQUEST_HIVE_SIGNATURES: (trxHash: string) =>
    send({ type: 'REQUEST_HIVE_SIGNATURES', data: { trxHash }, private: true }),

  /** Share the signatures of an unwrap with one or all peers */
  HIVE_SIGNATURES: (
    trxHash: string,
    { operators, list, size }: Signatures,
    ws?: WebSocket
  ) => {
    // beta.2 disconnects on an empty list
    if (size > 0) {
      const data = { trxHash, operators, signatures: list }
      send({ type: 'HIVE_SIGNATURES', data, private: !!ws }, ws)
    }
  },

  /** Ask for signatures for a wrap */
  REQUEST_WRAP_SIGNATURES: (msgHash: string) =>
    send({ type: 'REQUEST_WRAP_SIGNATURES', data: { msgHash }, private: true }),

  /** Share the signatures of a wrap with one or all peers */
  WRAP_SIGNATURES: (wrap: Wrap, ws?: WebSocket) => {
    const { operators, list, size } = wrap.signatures
    if (size > 0) {
      const { chainName } = wrap.data
      const { msgHash } = wrap
      const data = { chainName, msgHash, operators, signatures: list }
      send({ type: 'WRAP_SIGNATURES', data, private: !!ws }, ws)
    }
  },

  /** Ask for the votes of a proposal */
  REQUEST_GOVERNANCE: (proposalKey: ProposalKey) =>
    send({ type: 'REQUEST_GOVERNANCE', data: { proposalKey }, private: true }),

  /** Share one vote with one or all peers */
  GOVERNANCE: (
    data: { proposalKey: ProposalKey; operator: string; signature: string },
    ws?: WebSocket
  ) => send({ type: 'GOVERNANCE', data, private: !!ws }, ws),
}
