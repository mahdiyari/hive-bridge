import { PrivateKey } from 'hive-tx'
import { config } from '@/core/config'
import { SignatureResult } from '@/core/Signatures'
import { sha256String } from '@/utils/p2p.utils'
import { verifyHiveSignature } from '@/utils/signature.utils'
import { operators } from './Operators'
import { p2pNetwork } from './P2PNetwork'

interface Heartbeat {
  operator: string
  peerId: string
  timestamp: number
}

/** What the operator signs - all versions must have the keys in this order */
const digestOf = ({ operator, peerId, timestamp }: Heartbeat) =>
  sha256String(JSON.stringify({ operator, peerId, timestamp }))

/** Operators tell the others regularly that they are online */
export const startHeartbeat = () => {
  const { username, activeKey } = config.hive.operator
  if (!username || !activeKey) {
    return
  }
  const key = PrivateKey.from(activeKey)
  setInterval(() => {
    const data = {
      operator: username,
      peerId: p2pNetwork.myId,
      timestamp: Date.now(),
    }
    const signature = key.sign(digestOf(data)).customToString()
    p2pNetwork.sendMessage({
      type: 'HEARTBEAT',
      data: { ...data, signature },
      private: false,
    })
    operators.get(username)?.updateLastSeen()
  }, config.network.p2p.heartbeatInterval)
}

export const validateHeartbeat = (
  msg: Heartbeat & { signature: string }
): SignatureResult => {
  const operator = operators.get(msg.operator)
  // Reject old messages and the ones already seen
  if (
    !operator ||
    msg.timestamp <= operator.lastHeartbeat ||
    Math.abs(Date.now() - msg.timestamp) > config.network.message.maxAgeMs
  ) {
    return 'ignored'
  }
  if (!verifyHiveSignature(msg.signature, digestOf(msg), operator.publicKey)) {
    return 'invalid'
  }
  operator.lastHeartbeat = msg.timestamp
  operator.updateLastSeen()
  return 'added'
}
