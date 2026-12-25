import { config } from '@/core/config'
import { sha256String } from '@/utils/p2p.utils'
import { PrivateKey } from 'hive-tx'
import { p2pNetwork } from './P2PNetwork'
import { WebSocket } from 'ws'
import { pendingUnwraps } from '@/core/Unwraps'
import { pendingWraps } from '@/core/Wraps'
import { ProposalKey } from '@/types/governance.types'
import { version } from '../../package.json'
import {
  GovernanceMessage,
  HeartbeatMessage,
  HelloAckMessage,
  HelloMessage,
  HiveSignaturesMessage,
  PeerListMessage,
  RequestGovernanceMessage,
  RequestHiveSignatures,
  RequestPeersMessage,
  RequestWrapSignatures,
  SignaturesMessage,
} from './zodSchemas'

export const messageList = {
  /** The first message to send for handshake */
  HELLO: (ws: WebSocket, myId: string, port: number) => {
    const helloMsg: HelloMessage = {
      type: 'HELLO',
      data: {
        peerId: myId,
        port,
        version,
      },
      private: true,
    }
    p2pNetwork.wsSend(ws, helloMsg)
  },
  /** Response to HELLO to finish handshake - return remoteId for verification */
  HELLO_ACK: (ws: WebSocket, myId: string, remoteId: string) => {
    const ackMsg: HelloAckMessage = {
      type: 'HELLO_ACK',
      data: {
        peerId: myId,
        remoteId,
        version,
      },
      private: true,
    }
    p2pNetwork.wsSend(ws, ackMsg)
  },
  /** Regular heartbeat broadcasted by operators */
  HEARTBEAT: (myId: string) => {
    const USERNAME = config.hive.operator.username
    const ACTIVE_KEY = config.hive.operator.activeKey
    if (!USERNAME || !ACTIVE_KEY) {
      return
    }
    const msg = {
      operator: USERNAME,
      peerId: myId,
      timestamp: Date.now(),
    }
    const signature = signHeartbeat(msg, PrivateKey.from(ACTIVE_KEY))
    const heartbeatMsg: HeartbeatMessage = {
      type: 'HEARTBEAT',
      data: {
        ...msg,
        signature,
      },
      private: false,
    }
    p2pNetwork.sendMessage(heartbeatMsg)
  },

  /** Ask for signatures for an unwrap */
  REQUEST_HIVE_SIGNATURES: (trxHash: string) => {
    const requestHiveSigMsg: RequestHiveSignatures = {
      type: 'REQUEST_HIVE_SIGNATURES',
      data: {
        trxHash,
      },
      private: true,
    }
    p2pNetwork.sendMessage(requestHiveSigMsg)
  },
  /** Send signatures of an unwrap to all peers or to just provided peer */
  HIVE_SIGNATURES: (unwrapInfo: UnwrapInfo, ws?: WebSocket) => {
    const { trxHash, operators, signatures } = unwrapInfo
    const unwrap = pendingUnwraps.getUnwrap(trxHash)
    // Peers disconnect on empty lists
    if (!unwrap || unwrap.signatures.size === 0) {
      return
    }
    const message: HiveSignaturesMessage = {
      type: 'HIVE_SIGNATURES',
      data: {
        trxHash,
        operators: operators ?? unwrap.signatures.operators,
        signatures: signatures ?? unwrap.signatures.list,
      },
      private: ws ? true : false,
    }
    if (ws) {
      p2pNetwork.wsSend(ws, message)
    } else {
      p2pNetwork.sendMessage(message)
    }
  },

  /** Ask for more peer addresses */
  REQUEST_PEERS: () => {
    const reqPeersMsg: RequestPeersMessage = {
      type: 'REQUEST_PEERS',
      private: true,
    }
    p2pNetwork.sendMessage(reqPeersMsg)
  },
  /** Share our peer list with other peers who asked for it */
  PEER_LIST: (ws: WebSocket, addresses: string[]) => {
    const peerListMsg: PeerListMessage = {
      type: 'PEER_LIST',
      data: {
        peers: addresses,
      },
      private: true,
    }
    p2pNetwork.wsSend(ws, peerListMsg)
  },

  /** Ask for signatures for a wrap */
  REQUEST_WRAP_SIGNATURES: (msgHash: string) => {
    const reqWrapSigsMsg: RequestWrapSignatures = {
      type: 'REQUEST_WRAP_SIGNATURES',
      data: {
        msgHash,
      },
      private: true,
    }
    p2pNetwork.sendMessage(reqWrapSigsMsg)
  },
  /** Share signatures with one or more peers */
  WRAP_SIGNATURES: (wrapInfo: WrapInfo, ws?: WebSocket) => {
    const { msgHash, operators, signatures } = wrapInfo
    const wrap = pendingWraps.getWrapByHash(msgHash)
    // Peers disconnect on empty lists
    if (!wrap || wrap.signatures.size === 0) {
      return
    }
    const message: SignaturesMessage = {
      type: 'WRAP_SIGNATURES',
      data: {
        chainName: wrap.data.chainName,
        msgHash,
        operators: operators ?? wrap.signatures.operators,
        signatures: signatures ?? wrap.signatures.list,
      },
      private: ws ? true : false,
    }
    if (ws) {
      p2pNetwork.wsSend(ws, message)
    } else {
      p2pNetwork.sendMessage(message)
    }
  },
  GOVERNANCE: (govInfo: GovernanceMessage['data'], ws?: WebSocket) => {
    const message: GovernanceMessage = {
      type: 'GOVERNANCE',
      data: govInfo,
      private: ws ? true : false,
    }
    if (ws) {
      p2pNetwork.wsSend(ws, message)
    } else {
      p2pNetwork.sendMessage(message)
    }
  },
  REQUEST_GOVERNANCE: (proposalKey: ProposalKey) => {
    const message: RequestGovernanceMessage = {
      type: 'REQUEST_GOVERNANCE',
      data: {
        proposalKey,
      },
      private: true,
    }
    p2pNetwork.sendMessage(message)
  },
}

interface WrapInfo {
  msgHash: string
  operators?: string[]
  signatures?: string[]
}

interface UnwrapInfo {
  trxHash: string
  operators?: string[]
  signatures?: string[]
}

interface Heartbeat {
  operator: string
  peerId: string
  timestamp: number
}
interface SignedHeartbeat extends Heartbeat {
  signature: string
}

/** Operators need to sign the heartbeat msg */
const signHeartbeat = (msg: Heartbeat, key: PrivateKey) => {
  const hash = <Uint8Array>sha256String(JSON.stringify(msg), false)
  return key.sign(hash).customToString()
}
