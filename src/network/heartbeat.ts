import { createHash } from 'node:crypto'
import { PrivateKey } from 'hive-tx'
import { isUpToDate } from '@/blockchain'
import { config } from '@/core/config'
import { SignatureResult } from '@/core/Signatures'
import { logger } from '@/utils/logger'
import { verifyHiveSignature } from '@/utils/signature.utils'
import { operators } from './Operators'
import { p2pNetwork } from './P2PNetwork'

interface Heartbeat {
  operator: string
  timestamp: number
}

/** What the operator signs - all versions must have the keys in this order */
const digestOf = ({ operator, timestamp }: Heartbeat) =>
  createHash('sha256').update(JSON.stringify({ operator, timestamp })).digest()

/** Operators tell the others regularly that they are online and can sign */
export const startHeartbeat = () => {
  const { username, activeKey } = config.hive.operator
  if (!username || !activeKey) {
    return
  }
  const key = PrivateKey.from(activeKey)
  const publicKey = key.createPublic().toString()
  setInterval(() => {
    const operator = operators.get(username)
    // The others reject the heartbeat of another key
    if (operator?.publicKey !== publicKey) {
      // Empty means that we didn't read the treasury yet
      if (operators.size > 0) {
        logger.error(
          `ACTIVE_KEY is not the key of an operator named ${username}, so the others ignore this node. Check USERNAME and ACTIVE_KEY in .env, and that ${username} is an operator`
        )
      }
      return
    }
    // The others would count on our signatures, but we can't sign without the chains
    if (!isUpToDate()) {
      return
    }
    const data = { operator: username, timestamp: Date.now() }
    const signature = key.sign(digestOf(data)).customToString()
    p2pNetwork.sendMessage({
      type: 'HEARTBEAT',
      data: { ...data, signature },
      private: false,
    })
    // Peers can send it back to us
    operator.lastHeartbeat = data.timestamp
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
  return 'added'
}
