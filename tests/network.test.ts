import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import https from 'node:https'
import { AddressInfo } from 'node:net'
import { afterEach, mock, test } from 'node:test'
import tls from 'node:tls'
import axios from 'axios'
import express from 'express'
import { ClientOptions, WebSocket, WebSocketServer } from 'ws'
import { config } from '@/core/config'
import {
  addPayout,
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
config.general.knownPeers = [`${KNOWN}:3018`]

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { startListening } = await import('@/network/startListening')
const { API } = await import('@/network/API')
const { peers } = await import('@/network/Peers')
const { operators } = await import('@/network/Operators')
const { pendingUnwraps } = await import('@/core/Unwraps')
const { messageList } = await import('@/network/messageList')
const { FullMessageSchema } = await import('@/network/zodSchemas')
const { logger } = await import('@/utils/logger')
const { checkPeerStatus, messageHash } = await import('@/utils/p2p.utils')
const { generateSelfSignedCert } = await import('@/utils/ssl.utils')
const network = p2pNetwork as any

// Only local connections in tests
const dialed: string[] = []
const { connectToPeer } = network
network.connectToPeer = (address: string) => dialed.push(address)
const app = express()
API(app)
startListening()
const { mock: timers } = mock.method(globalThis, 'setInterval')
p2pNetwork.start(app)
timers.restore()
await until('operators', () => operators.size === 2)
await until('the server', () => checkPeerStatus(`127.0.0.1:${PORT}`))

const encode = (message: any, timestamp = Date.now()) => {
  const full = { ...message, timestamp }
  return JSON.stringify({
    ...full,
    hash: messageHash(full),
  })
}
const clients: WebSocket[] = []
/** Connect to the node over a real socket */
const connect = async (options: ClientOptions = {}) => {
  const peerId = randomUUID()
  const ws = new WebSocket(`wss://127.0.0.1:${PORT}`, {
    rejectUnauthorized: false,
    ...options,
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
  await until('the handshake', () =>
    messages.some((m) => m.type === 'HELLO_ACK')
  )
  return { ws, peerId, messages }
}
/** Wait until the node handled what the client sent, and the client got what the node sent */
const settle = async (...clients: { ws: WebSocket }[]) => {
  for (const { ws } of clients) {
    ws.ping()
    await once(ws, 'pong', { signal: AbortSignal.timeout(10_000) })
  }
}
/** An incoming socket from any address without a network */
const fakeSocket = (remoteAddress: string) => {
  const ws: any = new EventEmitter()
  Object.assign(ws, {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send: (m: string) => ws.sent.push(m),
    ping: () => ws.emit('pong'),
    // Has no close(), because a peer can ignore the close frame and keep sending
    terminate: () => {
      if (ws.readyState === 1) {
        ws.readyState = 3
        ws.emit('close')
      }
    },
  })
  network.handleIncomingConnection(ws, { socket: { remoteAddress } })
  return ws
}
const fakeConnection = (
  remoteAddress: string,
  {
    type = 'HELLO',
    peerId = randomUUID() as string,
    version = '1.0.0-beta.2',
    clock = 0,
  } = {}
) => {
  const ws = fakeSocket(remoteAddress)
  const data = { peerId, port: 3018, version }
  ws.emit('message', encode({ type, data, private: true }, Date.now() + clock))
  return { ws, peerId }
}
const isOpen = ({ ws }: { ws: { readyState: number } }) => ws.readyState === 1
const removeAll = () => {
  clients.forEach((ws) => ws.terminate())
  peers.getAllPeers().forEach((peer) => {
    peer.ws.terminate()
    peers.removePeer(peer)
  })
}
afterEach(removeAll)

/** A pending payout and how to sign it */
const pendingPayout = async (name: string) => {
  const trxHash = txHash(name)
  const trx = await addPayout(pendingUnwraps, trxHash, 'op1')
  const sign = (key: string) =>
    keyOf(key).sign(trx.digest().digest).customToString()
  /** @param signed Operators and their signatures */
  const message = (signed: [string, string][], isPrivate = false) => ({
    type: 'HIVE_SIGNATURES',
    data: {
      trxHash,
      operators: signed.map(([operator]) => operator),
      signatures: signed.map(([, signature]) => signature),
    },
    private: isPrivate,
  })
  const signedBy = () => pendingUnwraps.getUnwrap(trxHash)!.signatures.operators
  return { trxHash, sign, message, signedBy }
}
const signaturesIn = (messages: any[]) =>
  messages.filter((m) => m.type === 'HIVE_SIGNATURES')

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
  // 4 public and at most 18 private ones
  await until('the prune', () => others.filter(isOpen).length <= 22)
  assert.ok(isOpen(known))
  assert.ok(dialed.includes(`${KNOWN}:3018`))
})

test('the handshake refuses everyone who should not be a peer', () => {
  const ip = '203.0.113.5'
  for (const wrong of [
    { type: 'NEW_TYPE' },
    { type: 'REQUEST_PEERS' },
    { version: '1.0.0-beta.1' },
    { version: 'x' },
    { peerId: network.myId },
  ]) {
    assert.ok(!isOpen(fakeConnection(ip, wrong)), JSON.stringify(wrong))
  }
  // Anyone can claim the id of a known peer, so that one wins
  const fake = fakeConnection(ip)
  const known = fakeConnection(KNOWN, { peerId: fake.peerId })
  const duplicate = fakeConnection(ip, { peerId: fake.peerId })
  assert.deepEqual([fake, known, duplicate].map(isOpen), [false, true, false])
  assert.equal(peers.getAllPeers()[0].ip, KNOWN)
})

test('a connection without a handshake is closed', async () => {
  const { p2p } = config.network
  const { handshakeTimeout } = p2p
  p2p.handshakeTimeout = 50
  const ws = fakeSocket('203.0.113.5')
  p2p.handshakeTimeout = handshakeTimeout
  await until('the timeout', () => !isOpen({ ws }))
})

test('the wrong clock of a known peer is reported', (t) => {
  const { mock: warning } = t.mock.method(logger, 'warning', () => {})
  fakeConnection('203.0.113.5', { clock: -10_000 })
  fakeConnection(KNOWN)
  assert.equal(warning.callCount(), 0)
  removeAll()
  fakeConnection(KNOWN, { clock: -10_000 })
  assert.match(String(warning.calls[0]?.arguments), /clock/)
})

test('the node dials a peer and checks who answers', async (t) => {
  const server = https.createServer(await generateSelfSignedCert())
  const wss = new WebSocketServer({ server })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const { port } = server.address() as AddressInfo
  const dial = () => connectToPeer.call(network, `127.0.0.1:${port}`, true)
  const answer = async (remoteId?: string) => {
    dial()
    const [ws] = await once(wss, 'connection')
    const [raw] = await once(ws, 'message')
    const { hash, ...hello } = JSON.parse(raw.toString())
    assert.equal(hello.type, 'HELLO')
    assert.equal(hello.data.port, PORT)
    // beta.2 disconnects on a wrong one
    assert.equal(hash, messageHash(hello))
    const data = {
      peerId: randomUUID(),
      remoteId: remoteId ?? hello.data.peerId,
      version: '1.0.0-beta.2',
    }
    ws.send(encode({ type: 'HELLO_ACK', data, private: true }))
    return ws
  }
  const wrong = await answer(randomUUID())
  await until('the refusal', () => !isOpen({ ws: wrong }))
  assert.equal(peers.getAllPeers().length, 0)
  await answer()
  await until('the peer', () => peers.getAllPeers()[0]?.port === port)
  const { mock: connections } = t.mock.method(network, 'handleConnection')
  dial()
  assert.equal(connections.callCount(), 0, 'dialed a connected peer again')
  server.close()
})

test('a dead link is closed, and a closed peer can return at once', async () => {
  const dead = await connect({ autoPong: false })
  const alive = await connect()
  const { pingInterval, peerCheckInterval } = config.network.p2p
  const { calls } = timers
  const ping = calls.find(({ arguments: [, ms] }) => ms === pingInterval)!
    .arguments[0] as () => void
  ping()
  await until('the pong', () => peers.getAllPeers()[1].alive)
  ping()
  await until('the end of the dead link', () => !isOpen(dead))
  await settle(alive)
  assert.deepEqual(
    peers.getAllPeers().map((peer) => peer.id),
    [alive.peerId]
  )
  // With a fixed interval two nodes can dial each other at the same instant forever
  assert.ok(calls.every(({ arguments: [, ms] }) => ms !== peerCheckInterval))
})

test('only an address which can be reached from the internet is public', async (t) => {
  t.mock.method(axios, 'get', async () => ({ data: { status: 'OK' } }))
  // The gateway of Docker leads to ourselves
  fakeConnection('172.18.0.1')
  fakeConnection('203.0.113.5')
  await until('the check', () => peers.getAllPeers()[1].isPublic)
  assert.equal(peers.getAllPeers()[0].isPublic, false)
})

test('F4: invalid signatures use up the rate limit of the sender', async (t) => {
  const { mock: penalties } = t.mock.method(p2pNetwork, 'penalize')
  const { sign, message } = await pendingPayout('f4')
  const attacker = await connect()
  const signature = sign('evil')
  for (let i = 0; i < 90; i++) {
    attacker.ws.send(encode(message([['op1', signature]])))
  }
  await settle(attacker)
  // 5 every second
  assert.ok(penalties.callCount() < 30, `${penalties.callCount()} were checked`)
})

test('a bad signature does not hide the others of a message', async (t) => {
  const { mock: penalties } = t.mock.method(p2pNetwork, 'penalize')
  const [sender, other] = [await connect(), await connect()]
  const { sign, message, signedBy } = await pendingPayout('bad entry')
  const bad: [string, string] = ['op1', sign('the old key of op1')]
  const good: [string, string] = ['op2', sign('op2')]
  // The same operator again must not cost another check
  sender.ws.send(encode(message([...Array(49).fill(bad), good])))
  await settle(sender)
  assert.deepEqual(signedBy(), [])
  sender.ws.send(encode(message([bad, good])))
  await settle(sender, other)
  assert.deepEqual(signedBy(), ['op2'])
  assert.equal(penalties.callCount(), 1)
  // Others would penalize us for the bad one
  assert.deepEqual(signaturesIn(other.messages), [])
})

test('a signature which was not checked is not repeated', async () => {
  const [sender, other] = [await connect(), await connect()]
  const { trxHash, sign, message, signedBy } = await pendingPayout('unchecked')
  pendingUnwraps.getUnwrap(trxHash)!.addSignature('op1', sign('op1'))
  const signed = message([
    ['op1', sign('evil')],
    ['op2', sign('op2')],
  ])
  sender.ws.send(encode(signed))
  await settle(sender, other)
  assert.deepEqual(signedBy(), ['op1', 'op2'])
  assert.deepEqual(signaturesIn(other.messages), [])
})

test('a peer over the rate limit is heard again later', async () => {
  const peer = await connect()
  const { ws } = peers.getAllPeers()[0]
  for (let i = 0; i < 150; i++) {
    peer.ws.send(encode({ type: 'NEW_TYPE', private: true }))
  }
  await settle(peer)
  await until('the refill', () => !network.messageCount.has(ws))
  const { sign, message, signedBy } = await pendingPayout('refill')
  peer.ws.send(encode(message([['op1', sign('op1')]])))
  await settle(peer)
  assert.deepEqual(signedBy(), ['op1'])
})

test('peers ask for addresses and get the public ones of the others', async (t) => {
  t.mock.method(axios, 'get', async () => ({ data: { status: 'OK' } }))
  const { ws } = fakeConnection('203.0.113.5')
  fakeConnection('172.18.0.1')
  fakeConnection('203.0.113.6')
  await until('the check', () => peers.getAllPeers()[2].isPublic)
  ws.sent.length = 0
  ws.emit('message', encode({ type: 'REQUEST_PEERS', private: true }))
  network.checkPeers()
  const [answer, request] = ws.sent.map((m: string) => JSON.parse(m))
  assert.equal(answer.type, 'PEER_LIST')
  assert.deepEqual(answer.data.peers, ['203.0.113.6:3018'])
  assert.equal(request.type, 'REQUEST_PEERS')
})

test('signatures count with any clock, but only recent and public ones are repeated', async () => {
  const [sender, other] = [await connect(), await connect()]
  for (const [name, seconds, isPrivate] of [
    ['recent', -1, false],
    // beta.2 closes the link of who sends these
    ['past', -60, false],
    ['future', 60, false],
    ['private', 0, true],
  ] as const) {
    const { sign, message, signedBy } = await pendingPayout(name)
    const signed = message([['op1', sign('op1')]], isPrivate)
    const timestamp = Date.now() + seconds * 1000
    other.messages.length = 0
    // Only new ones are repeated, otherwise the peers repeat it to each other forever
    sender.ws.send(encode(signed, timestamp))
    sender.ws.send(encode(signed, timestamp))
    await settle(sender, other)
    assert.deepEqual(signedBy(), ['op1'], name)
    // With another timestamp beta.2 would repeat it once for every sender
    assert.deepEqual(
      signaturesIn(other.messages).map((m) => m.timestamp),
      name === 'recent' ? [timestamp] : [],
      name
    )
  }
  assert.deepEqual(signaturesIn(sender.messages), [])
})

test('what a newer version adds is ignored without closing the link', async () => {
  const [sender, other] = [await connect(), await connect()]
  const { sign, message, signedBy } = await pendingPayout('newer version')
  const known = message([['op1', sign('op1')]])
  sender.ws.send(encode({ type: 'NEW_TYPE', private: true }))
  sender.ws.send(encode({ ...known, data: { ...known.data, added: 1 } }))
  await settle(sender, other)
  assert.ok(isOpen(sender))
  assert.deepEqual(signedBy(), ['op1'])
  // beta.2 closes the link of who sends an unknown field or a wrong hash
  const [{ hash, timestamp, ...repeated }] = signaturesIn(other.messages)
  assert.deepEqual(repeated, known)
  assert.equal(hash, messageHash({ ...known, timestamp }))
})

test('a chain which beta.2 does not know is refused', () => {
  const isValid = (chainName: string) =>
    FullMessageSchema.safeParse({
      type: 'WRAP_SIGNATURES',
      data: { chainName, msgHash: 'x', operators: ['x'], signatures: ['x'] },
      private: false,
      timestamp: 1,
    }).success
  assert.deepEqual(['ETH', 'X'].map(isValid), [true, false])
})

test('a message which is too big closes the link', async () => {
  const peer = await connect()
  peer.ws.send('x'.repeat(config.network.p2p.maxMessageSize + 1))
  await until('the end of the link', () => !isOpen(peer))
})

test('a request is answered only to who asked', async () => {
  const [asking, other] = [await connect(), await connect()]
  const { trxHash, sign, message } = await pendingPayout('request')
  const signature = sign('op1')
  pendingUnwraps.getUnwrap(trxHash)!.addSignature('op1', signature)
  asking.ws.send(
    encode({
      type: 'REQUEST_HIVE_SIGNATURES',
      data: { trxHash },
      private: true,
    })
  )
  await settle(asking, other)
  const [{ hash, timestamp, ...answer }] = signaturesIn(asking.messages)
  assert.deepEqual(answer, message([['op1', signature]], true))
  assert.deepEqual(signaturesIn(other.messages), [])
})

test('missing signatures are requested slower than the rate limit', async (t) => {
  for (let i = 0; i < 30; i++) await pendingPayout(`missing ${i}`)
  const { mock: requests } = t.mock.method(
    messageList,
    'REQUEST_HIVE_SIGNATURES'
  )
  const start = Date.now()
  await (pendingUnwraps as any).processAll()
  const rate = requests.callCount() / ((Date.now() - start) / 1000)
  assert.ok(requests.callCount() >= 30)
  assert.ok(rate < config.network.p2p.messageRateLimit, `${rate} per second`)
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
