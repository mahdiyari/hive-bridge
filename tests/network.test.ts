import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import https from 'node:https'
import { AddressInfo } from 'node:net'
import { afterEach, test } from 'node:test'
import tls from 'node:tls'
import { Transaction } from 'hive-tx'
import { WebSocket } from 'ws'
import { config } from '@/core/config'
import {
  EthMock,
  HiveMock,
  keyOf,
  startMocks,
  txHash,
  until,
  wait,
} from './mock'

const PORT = 24680
const KNOWN = '198.51.100.7'
await startMocks(new HiveMock(['op1', 'op2'], 2), new EthMock())
config.general.port = PORT
config.general.host = '127.0.0.1'
config.general.knownPeers = `${KNOWN}:3018`

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { peers } = await import('@/network/Peers')
const { operators } = await import('@/network/Operators')
const { pendingUnwraps } = await import('@/core/Unwraps')
const { canonicalJsonStringify, checkPeerStatus, messageHash } = await import(
  '@/utils/p2p.utils'
)
const { generateSelfSignedCert } = await import('@/utils/ssl.utils')
const network = p2pNetwork as any

// Only local connections in tests
const dialed: string[] = []
network.connectToPeer = (address: string) => dialed.push(address)
p2pNetwork.start()
await until('operators', () => operators.size === 2)
await until('the server', () => checkPeerStatus(`127.0.0.1:${PORT}`))

const encode = (message: any, timestamp = Date.now()) => {
  const full = { ...message, timestamp }
  return JSON.stringify({
    ...full,
    hash: messageHash(canonicalJsonStringify(full)),
  })
}
const clients: WebSocket[] = []
/** Connect to the node over a real socket */
const connect = async (peerId: string = randomUUID()) => {
  const ws = new WebSocket(`wss://127.0.0.1:${PORT}`, {
    rejectUnauthorized: false,
  })
  clients.push(ws)
  ws.on('error', () => {})
  await new Promise((r) => ws.once('open', r))
  const messages: any[] = []
  ws.on('message', (m) => messages.push(JSON.parse(m.toString())))
  ws.send(
    encode({
      type: 'HELLO',
      data: { peerId, port: 7777, version: '1.0.0-beta.2' },
      private: true,
    })
  )
  await wait(100)
  return { ws, peerId, messages }
}
/** An incoming connection from any address without a network */
const fakeConnection = (remoteAddress: string) => {
  const ws: any = new EventEmitter()
  Object.assign(ws, {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send: (m: string) => ws.sent.push(m),
  })
  ws.close = ws.terminate = () => {
    if (ws.readyState === 1) {
      ws.readyState = 3
      ws.emit('close')
    }
  }
  network.handleIncomingConnection(ws, { socket: { remoteAddress } })
  const peerId = randomUUID()
  ws.emit(
    'message',
    encode({
      type: 'HELLO',
      data: { peerId, port: 3018, version: '1.0.0-beta.2' },
      private: true,
    })
  )
  return { ws, peerId }
}
const isOpen = ({ ws }: { ws: { readyState: number } }) => ws.readyState === 1
const removeAll = () => {
  clients.forEach((ws) => ws.terminate())
  peers.getAllPeers().forEach((peer) => {
    peer.ws.terminate()
    peers.removePeer(peer.id)
  })
}
afterEach(removeAll)

test('F7: one machine cannot take all the connections', () => {
  const open = (address: (i: number) => string, count: number) =>
    Array.from({ length: count }, (_, i) => fakeConnection(address(i))).filter(
      isOpen
    ).length
  assert.equal(
    open(() => '::ffff:203.0.113.5', 10),
    3,
    'IPv4'
  )
  assert.equal(
    open((i) => `2001:db8:1:1::${i + 1}`, 10),
    3,
    'IPv6 /64'
  )
  removeAll()
  // Docker can show the gateway as the address of every peer
  assert.equal(
    open(() => '::ffff:172.18.0.1', 20),
    20,
    'Docker'
  )
  removeAll()
  assert.equal(
    open((i) => `203.0.113.${i}`, 100),
    36,
    'total'
  )
  assert.ok(isOpen(fakeConnection(KNOWN)), 'a known peer must have room')
})

test('F7: a refused connection cannot stop the node', async () => {
  const { hasRoomFor } = network
  network.hasRoomFor = () => false
  const errors: Error[] = []
  const onError = (e: Error) => errors.push(e)
  process.on('uncaughtException', onError)
  const socket = tls.connect({
    host: '127.0.0.1',
    port: PORT,
    rejectUnauthorized: false,
  })
  socket.on('error', () => {})
  await once(socket, 'secureConnect')
  const request = [
    'GET / HTTP/1.1',
    'Host: x',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}`,
    '\r\n',
  ].join('\r\n')
  // An invalid frame in the same packet as the request
  socket.write(
    Buffer.concat([Buffer.from(request), Buffer.from('ffffffff', 'hex')])
  )
  socket.resume()
  await once(socket, 'close')
  await wait(100)
  process.off('uncaughtException', onError)
  network.hasRoomFor = hasRoomFor
  assert.deepEqual(errors, [])
})

test('F7: known peers are never pruned and always redialed', async () => {
  const known = fakeConnection(KNOWN)
  const others = Array.from({ length: 36 }, (_, i) =>
    fakeConnection(`203.0.113.${i}`)
  )
  dialed.length = 0
  // Three public peers used to be enough to forget the known ones
  peers
    .getAllPeers()
    .slice(1, 5)
    .forEach((peer) => (peer.isPublic = true))
  for (let i = 0; i < 3; i++) network.checkPeers()
  await wait(2300)
  assert.ok(isOpen(known))
  assert.ok(others.filter(isOpen).length < 36)
  assert.ok(dialed.includes(`${KNOWN}:3018`))
})

test('F8: a refused duplicate cannot send anything', async () => {
  const first = await connect()
  const second = new EventEmitter() as any
  let terminated = false
  // Ignores the close frame, so close() alone leaves it usable for 30 seconds
  Object.assign(second, {
    readyState: 1,
    bufferedAmount: 0,
    send() {},
    close() {},
    terminate: () => (terminated = true),
  })
  network.handleIncomingConnection(second, {
    socket: { remoteAddress: '203.0.113.5' },
  })
  second.emit(
    'message',
    encode({
      type: 'HELLO',
      data: { peerId: first.peerId, port: 1, version: '1.0.0-beta.2' },
      private: true,
    })
  )
  assert.ok(terminated)
  assert.equal(first.ws.readyState, WebSocket.OPEN)
})

test('F9: an old message does not close the link of an honest peer', async () => {
  const peer = await connect()
  const old = Date.now() - config.network.message.maxAgeMs - 100
  peer.ws.send(encode({ type: 'REQUEST_PEERS', private: true }, old))
  await wait(200)
  assert.equal(peer.ws.readyState, WebSocket.OPEN)
})

test('F4: invalid signatures use up the rate limit of the sender', async () => {
  const trx = new Transaction({
    transaction: {
      expiration: '2030-01-01T00:00:00',
      extensions: [],
      operations: [
        [
          'transfer',
          { from: 'bridge4', to: 'op1', amount: '1.000 HIVE', memo: '' },
        ],
      ],
      ref_block_num: 1,
      ref_block_prefix: 2,
      signatures: [],
    } as any,
  })
  const trxHash = txHash('f4')
  await pendingUnwraps.addUnwrap(trxHash, trx)
  const attacker = await connect()
  const honest = await connect()
  const signature = keyOf('evil').sign(trx.digest().digest).customToString()
  for (let i = 0; i < 90; i++) {
    const operators = ['op1', `x${i}x`]
    attacker.ws.send(
      encode({
        type: 'HIVE_SIGNATURES',
        data: { trxHash, operators, signatures: [signature, signature] },
        private: false,
      })
    )
  }
  await wait(300)
  const sender = network.messageCount.get(peers.getWS(attacker.peerId))
  assert.ok(sender > 100 && sender < 160, `${sender} messages counted`)
  assert.ok(
    !honest.messages.some((m) => m.type === 'HIVE_SIGNATURES'),
    'junk was repeated to other peers'
  )
  // A valid one is repeated
  const valid = keyOf('op1').sign(trx.digest().digest).customToString()
  const other = await connect()
  other.ws.send(
    encode({
      type: 'HIVE_SIGNATURES',
      data: { trxHash, operators: ['op1'], signatures: [valid] },
      private: false,
    })
  )
  await until('the relay', () =>
    honest.messages.some((m) => m.type === 'HIVE_SIGNATURES')
  )
})

test('F5: a peer which does not read is removed', () => {
  const { ws } = fakeConnection('203.0.113.5')
  ws.bufferedAmount = 2 * 1024 * 1024
  p2pNetwork.sendMessage({ type: 'REQUEST_PEERS', private: true })
  assert.equal(ws.readyState, 3)
})

test('F41: a message has the same hash for all peers', () => {
  const connections = Array.from({ length: 18 }, (_, i) =>
    fakeConnection(`203.0.113.${i}`)
  )
  for (let i = 0; i < 100; i++) {
    connections.forEach(({ ws }) => (ws.sent.length = 0))
    p2pNetwork.sendMessage({ type: 'REQUEST_PEERS', private: true })
    assert.equal(
      new Set(connections.map(({ ws }) => JSON.parse(ws.sent[0]).hash)).size,
      1
    )
  }
})

test('F10: peer lists cannot cause a flood of connections', async () => {
  const peer = await connect()
  dialed.length = 0
  for (let i = 0; i < 20; i++) {
    const list = [1, 2, 3].map((j) => `203.0.113.${j}:${1000 + i}`)
    peer.ws.send(
      encode({
        type: 'PEER_LIST',
        data: {
          peers: [
            '127.0.0.1:22',
            '[::1]:22',
            '192.168.1.1:80',
            'localhost:22',
            ...list,
          ],
        },
        private: true,
      })
    )
  }
  await wait(1200)
  assert.ok(dialed.length <= 3, `${dialed.length} connections in 1.2 seconds`)
  assert.ok(
    dialed.every((address) => address.startsWith('203.')),
    String(dialed)
  )
})

test('F6: the reply of /status is limited in size and time and not redirected', async () => {
  let sent = 0
  let open = 0
  const server = https.createServer(
    await generateSelfSignedCert(),
    (req, res) => {
      open++
      res.on('close', () => open--)
      if (req.url === '/redirected') return res.end('{"status":"OK"}')
      if (mode === 'redirect') {
        res.writeHead(302, { location: `https://127.0.0.1:${port}/redirected` })
        return res.end()
      }
      const write = () => {
        while (!res.destroyed && res.write('x'.repeat(65536))) sent += 65536
        if (!res.destroyed) res.once('drain', write)
      }
      if (mode === 'endless') write()
    }
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  let mode = 'redirect'
  assert.equal(await checkPeerStatus(`127.0.0.1:${port}`), false, 'redirect')
  mode = 'endless'
  assert.equal(await checkPeerStatus(`127.0.0.1:${port}`, 300), false)
  await wait(200)
  assert.ok(sent < 20_000_000, `${sent} bytes were read`)
  mode = 'silent'
  assert.equal(await checkPeerStatus(`127.0.0.1:${port}`, 300), false)
  await wait(100)
  assert.equal(open, 0, 'the request is still open')
  server.close()
})
