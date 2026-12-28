import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { verifyHiveSignature } from '@/utils/signature.utils'
import { sha256String } from '@/utils/p2p.utils'
import {
  EthMock,
  HiveMock,
  keyOf,
  publicKeyOf,
  startMocks,
} from './mock'

await startMocks(new HiveMock(['op1', 'op2'], 2), new EthMock(), 'op1')

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { peers } = await import('@/network/Peers')
const { operators, startOperators } = await import('@/network/Operators')
const { startListening } = await import('@/network/startListening')
const { startHeartbeat } = await import('@/network/heartbeat')
const { logger } = await import('@/utils/logger')
const { addedChainServices } = await import('@/blockchain')
const { hiveService } = await import('@/blockchain/hive/HiveService')
startListening()
await startOperators()

const { mock: timers } = mock.method(globalThis, 'setInterval', () => {})
startHeartbeat()
timers.restore()
/** What the timer does */
const beat = timers.calls[0].arguments[0] as unknown as () => void

const link = (id: string) => {
  const sent: any[] = []
  const ws: any = { send: (m: string) => sent.push(JSON.parse(m)) }
  return { sent, peer: peers.addPeer(id, ws, '127.0.0.1', 1)! }
}
const [sender, other] = [link('sender'), link('other')]
const receive = (message: any) =>
  (p2pNetwork as any).handleMessage(message, sender.peer)

// All versions must have the keys in this order
const digestOf = ({ operator, peerId, timestamp }: any) =>
  sha256String(
    `{"operator":"${operator}","peerId":"${peerId}","timestamp":${timestamp}}`
  )

test('an operator sends heartbeats only if it can sign and with the key which counts', async () => {
  const op1 = operators.get('op1')!
  const { ETHHIVE, ETHHBD } = addedChainServices
  // The others would count on us, but we don't know the burns of HBD yet
  hiveService.knownUntil = ETHHIVE.lastPolledAt = Date.now()
  beat()
  assert.deepEqual([other.sent, op1.status()], [[], 'WAITING'])
  ETHHBD.lastPolledAt = Date.now()
  beat()
  const [heartbeat] = other.sent
  const { signature } = heartbeat.data
  assert.ok(
    verifyHiveSignature(signature, digestOf(heartbeat.data), op1.publicKey)
  )
  assert.equal(op1.status(), 'CONNECTED')
  other.sent.length = 0
  // Peers can send our own heartbeat back to us
  await receive(heartbeat)
  // The operator must know that the key is wrong
  const error = mock.method(logger, 'error', () => {})
  op1.publicKey = publicKeyOf('a new key')
  beat()
  assert.equal(error.mock.callCount(), 1)
  // But not while the treasury is not read yet
  const list = [...operators]
  operators.clear()
  beat()
  assert.equal(error.mock.callCount(), 1)
  error.mock.restore()
  for (const [name, operator] of list) operators.set(name, operator)
  assert.deepEqual(other.sent, [])
})

test('a heartbeat counts once, and only if it is new and signed by the operator', async () => {
  const op2 = operators.get('op2')!
  const heartbeat = (key: string, timestamp: number) => {
    const data = { operator: 'op2', peerId: 'x', timestamp }
    const signature = keyOf(key).sign(digestOf(data)).customToString()
    return {
      type: 'HEARTBEAT',
      data: { ...data, signature },
      private: false,
      timestamp: Date.now(),
    }
  }
  sender.sent.length = other.sent.length = 0
  const now = Date.now()
  await receive(heartbeat('evil', now))
  await receive(heartbeat('op2', now - 9000))
  await receive(heartbeat('op2', now + 60_000))
  assert.equal(op2.status(), 'WAITING')
  await receive(heartbeat('op2', now))
  await receive(heartbeat('op2', now))
  assert.equal(op2.status(), 'CONNECTED')
  assert.equal(other.sent.length, 1)
  assert.equal(sender.sent.length, 0)
  // One lost heartbeat is not a reason to report the operator
  op2.lastHeartbeat -= 45_000
  assert.equal(op2.status(), 'CONNECTED')
  op2.lastHeartbeat -= 10_000
  assert.equal(op2.status(), 'NOT_CONNECTED')
})
