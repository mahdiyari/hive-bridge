import { randomUUID } from 'node:crypto'
import { Express } from 'express'
import { version } from '../../package.json'
import { createServer as createSecureServer } from 'node:https'
import { WebSocketServer, WebSocket } from 'ws'
import { config } from '@/core/config'
import { Peer, peers } from './Peers'
import {
  isPrivateIP,
  isSameNetwork,
  normalizeIP,
} from '@/utils/p2p.utils'
import { logger, warnOnce } from '@/utils/logger'
import { generateSelfSignedCert } from '@/utils/ssl.utils'
import { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { sleep } from '@/utils/time.utils'
import semver from 'semver'
import { FullMessage, FullMessageSchema, Message } from './zodSchemas'

const cfg = config.network.p2p

type MessageHandler = (message: FullMessage, sender: Peer) => Promise<void>

class P2PNetwork {
  private readonly knownPeers = config.general.knownPeers
  /** IP of every open incoming connection, also before the handshake */
  private readonly incoming: Map<WebSocket, string> = new Map()
  private discovering = false
  /** Messages received from each connection */
  private readonly messageCount: Map<WebSocket, number> = new Map()
  private readonly port = config.general.port
  public readonly myId = randomUUID()
  private handler?: MessageHandler

  /** Start the P2P network - it shares the port with the app */
  public start(app: Express) {
    this.startServer(app).then(() => {
      this.connectToKnownPeers()
    })
    setInterval(() => {
      for (const [ws, count] of this.messageCount) {
        if (count > cfg.messageRateLimit) {
          this.messageCount.set(ws, count - cfg.messageRateLimit)
        } else {
          this.messageCount.delete(ws)
        }
      }
    }, 1_000)

    setInterval(() => this.pingPeers(), cfg.pingInterval)
    // Two nodes which dial each other at the same instant drop both links. With the same
    // interval they would do it again every time
    setInterval(
      () => this.checkPeers(),
      cfg.peerCheckInterval * (0.5 + Math.random())
    )
  }

  /** Set the handler of the messages which are not about the network itself */
  public onMessage(handler: MessageHandler) {
    this.handler = handler
  }

  /** Send the message to all peers except the one which sent it to us */
  public sendMessage(message: Message | FullMessage, sender?: Peer) {
    const encodedMsg = encode(message)
    for (const peer of peers.getAllPeers()) {
      if (peer !== sender) {
        this.send(peer.ws, encodedMsg)
      }
    }
  }

  public wsSend = (ws: WebSocket, msg: Message) => {
    this.send(ws, encode(msg))
  }

  private send(ws: WebSocket, encodedMsg: string) {
    if (ws.bufferedAmount > cfg.maxBufferedBytes) {
      logger.debug('Peer is not reading its messages. Removing the peer.')
      ws.terminate()
      return
    }
    ws.send(encodedMsg)
  }

  /** Start listening for incoming connections */
  private async startServer(app: Express) {
    const { cert, key } = await generateSelfSignedCert()
    const server = createSecureServer(
      {
        cert,
        key,
        handshakeTimeout: 10_000,
        headersTimeout: 5_000,
        requestTimeout: 10_000,
        maxHeaderSize: 4096,
      },
      app
    )
    const wss = new WebSocketServer({
      server,
      path: '/',
      maxPayload: cfg.maxMessageSize,
      // Finish handling a message before the next one, so penalize() works in time
      allowSynchronousEvents: false,
    })
    wss.on('connection', (ws, request) => {
      return this.handleIncomingConnection(ws, request)
    })
    const host = config.general.host
    server.listen(this.port, host, () => {
      logger.info(`API Server running on https://${host}:${this.port}`)
      logger.info(
        `WebSocket server running on wss://${host}:${this.port} ID: ${this.myId}`
      )
    })
  }

  /** Handles the incoming connection and handshake from peers */
  private handleIncomingConnection(ws: WebSocket, request: IncomingMessage) {
    const ip = normalizeIP(request.socket.remoteAddress || '')
    const known = this.isKnownHost(ip)
    if (!ip || (!known && !this.hasRoomFor(ip))) {
      // Data which arrived with the request can still cause an error, which stops the
      // node without a listener
      ws.on('error', () => {})
      // close() would keep the connection until the other side agrees
      return ws.terminate()
    }
    this.incoming.set(ws, ip)
    ws.on('close', () => this.incoming.delete(ws))
    this.handleConnection(ws, ip, known)
  }

  private isKnownHost(ip: string) {
    return this.knownPeers.some((address) => parseAddress(address)?.ip === ip)
  }

  private hasRoomFor(ip: string) {
    if (this.incoming.size >= cfg.maxPeers * 2) {
      return false
    }
    // Docker and reverse proxies can hide the address of all peers behind a
    // private one, so many peers can have it
    if (isPrivateIP(ip)) {
      return true
    }
    const sameNetwork = [...this.incoming.values()].filter((other) =>
      isSameNetwork(ip, other)
    )
    return sameNetwork.length < cfg.maxPerNetwork
  }

  /**
   * Handles the outgoing connections
   * peerAddress without wss:// e.g. 1.1.1.1:3018
   */
  private connectToPeer(peerAddress: string, known: boolean) {
    const address = parseAddress(peerAddress)
    if (!address) {
      logger.warning(`Bad peer address: ${JSON.stringify(peerAddress)}`)
      return
    }
    const { url, ip, port } = address
    if (this.isAlreadyConnected(ip, port)) {
      return
    }
    try {
      const ws = new WebSocket(url, {
        rejectUnauthorized: false,
        maxPayload: cfg.maxMessageSize,
        allowSynchronousEvents: false,
      })
      this.handleConnection(ws, ip, known, port)
      ws.on('open', () => {
        const data = { peerId: this.myId, port: this.port, version }
        this.wsSend(ws, { type: 'HELLO', data, private: true })
      })
    } catch {
      logger.debug(`Failed to connect to peer ${peerAddress}`)
    }
  }

  /**
   * Handle everything a connection sends until it closes
   * @param port Only for outgoing connections, the others tell it in the handshake
   */
  private handleConnection(
    ws: WebSocket,
    ip: string,
    known: boolean,
    port?: number
  ) {
    let peer: Peer | undefined
    let problem = ''
    const handshakeTimer = setTimeout(() => {
      problem = 'no answer'
      ws.terminate()
    }, cfg.handshakeTimeout)
    // ws closes after an error
    ws.on('error', (e) => {
      // It has no message if a name has several addresses
      problem ||= e.message || 'no connection'
      logger.debug(e)
    })
    ws.on('close', () => {
      clearTimeout(handshakeTimer)
      if (peer) {
        peers.removePeer(peer)
      } else if (known && port && problem) {
        // We try again every minute
        warnOnce(`Can't connect to the known peer ${ip}:${port}: ${problem}`)
      }
    })
    ws.on('pong', () => {
      if (peer) {
        peer.alive = true
      }
    })
    ws.on('message', (data) => {
      if (this.isRateLimited(ws)) {
        return logger.debug('Rate limit exceeded for peer:', peer?.id)
      }
      try {
        // Zod drops the unknown keys, also the dangerous ones like __proto__
        const message = FullMessageSchema.parse(JSON.parse(data.toString()))
        if (peer) {
          this.handleMessage(message, peer)
        } else {
          peer = this.finishHandshake(message, ws, ip, known, port)
          clearTimeout(handshakeTimer)
        }
      } catch (e) {
        logger.debug(e)
        // Later a newer version can send what we don't know, so only drop the message
        if (!peer) {
          // close() would keep reading its messages until the other side agrees
          ws.terminate()
        }
      }
    })
  }

  /** The first message must be HELLO, or HELLO_ACK if we connected - throws if it is bad */
  private finishHandshake(
    message: FullMessage,
    ws: WebSocket,
    ip: string,
    known: boolean,
    port?: number
  ) {
    if (message.type !== (port ? 'HELLO_ACK' : 'HELLO')) {
      throw new Error(`Got ${message.type} before the handshake`)
    }
    const { peerId, version: peerVersion } = message.data
    // Reject older versions after a breaking change
    if (!semver.gte(peerVersion, '1.0.0-beta.3')) {
      const problem = `The version ${peerVersion} of ${ip} is too old`
      if (known) {
        warnOnce(`${problem}. Tell this operator to update`)
      }
      throw new Error(problem)
    }
    if (message.type === 'HELLO_ACK' && message.data.remoteId !== this.myId) {
      throw new Error('Got the HELLO_ACK of another node')
    }
    if (message.type === 'HELLO' && peerId === this.myId) {
      throw new Error('Connected to ourselves')
    }
    const peerPort = message.type === 'HELLO' ? message.data.port : port!
    const peer = peers.addPeer(peerId, ws, ip, peerPort, known)
    if (!peer) {
      throw new Error(`Already connected to ${peerId}`)
    }
    // Signatures don't depend on the clock, but the heartbeats do
    const offset = Math.abs(Date.now() - message.timestamp)
    if (known && offset > config.network.message.maxAgeMs) {
      logger.warning(
        `The clock of this system or of ${ip} is wrong by ${
          offset / 1000
        } seconds`
      )
    }
    if (message.type === 'HELLO') {
      const data = { peerId: this.myId, remoteId: peerId, version }
      this.wsSend(ws, { type: 'HELLO_ACK', data, private: true })
    }
    return peer
  }

  /** Handle a message after the handshake - never rejects */
  private async handleMessage(message: FullMessage, sender: Peer) {
    try {
      if (message.type === 'PEER_LIST') {
        await this.connectToDiscovered(message.data.peers)
      } else if (message.type === 'REQUEST_PEERS') {
        this.sendPeerListTo(sender)
      } else {
        // It also repeats the valid ones to other peers
        await this.handler?.(message, sender)
      }
    } catch (e) {
      // Peers can send anything, a bad message must not stop the node
      logger.debug('Failed to handle a message from', sender.id, e)
    }
  }

  private isRateLimited(ws: WebSocket) {
    const count = this.messageCount.get(ws) || 0
    if (count > cfg.messageRateLimit) {
      return true
    }
    this.messageCount.set(ws, count + 1)
    return false
  }

  /** Verifying a signature is slow so an invalid one costs a peer 20 messages */
  public penalize({ ws }: Peer) {
    this.messageCount.set(ws, (this.messageCount.get(ws) || 0) + 20)
  }

  /** Add peers that are in knownPeers list */
  private connectToKnownPeers() {
    for (const peerAddress of this.knownPeers) {
      this.connectToPeer(peerAddress, true)
    }
  }

  /** Check if already connected to a peer address */
  private isAlreadyConnected(ip: string, port: number): boolean {
    return peers
      .getAllPeers()
      .some((peer) => peer.ip === ip && peer.port === port)
  }

  /** A dead link looks open for up to 15 minutes, and until then its peer can't return */
  private pingPeers() {
    for (const peer of peers.getAllPeers()) {
      if (peer.alive) {
        peer.alive = false
        peer.ws.ping()
      } else {
        logger.debug('No answer to the last ping from', peer.id)
        peer.ws.terminate()
      }
    }
  }

  private checkPeers() {
    const publicPeers = getPublicPeers()
    this.pruneExcessPeers(peers.getAllPeers().filter((p) => !p.isPublic))
    this.pruneExcessPeers(publicPeers)
    // Other peers can all be the same person, so always stay with the known ones
    this.connectToKnownPeers()
    if (publicPeers.length < cfg.minimumPublicPeers) {
      this.sendMessage({ type: 'REQUEST_PEERS', private: true })
    }
  }

  /** Remove random peers if we have too many */
  private async pruneExcessPeers(allPeers: Peer[]) {
    const peerList = allPeers.filter((peer) => !peer.known)
    const removed: Peer[] = []
    while (peerList.length > cfg.maxPeers) {
      const index = Math.floor(Math.random() * peerList.length)
      removed.push(...peerList.splice(index, 1))
    }
    // Send them our peer list first, so they can connect to other peers
    removed.forEach((peer) => this.sendPeerListTo(peer))
    await sleep(2000)
    for (const peer of removed) {
      logger.debug('Pruning excess peer:', peer.id)
      peer.ws.terminate()
    }
  }

  /** Peers can send a list anytime, so use one at a time and only if needed */
  private async connectToDiscovered(addresses: string[]) {
    if (
      this.discovering ||
      addresses.length > cfg.maxPeers * 2 ||
      getPublicPeers().length >= cfg.minimumPublicPeers
    ) {
      return
    }
    this.discovering = true
    for (const address of addresses) {
      if (peers.getAllPeers().length >= cfg.maxPeers * 2) {
        break
      }
      const ip = parseAddress(address)?.ip
      if (ip && isIP(ip) && !isPrivateIP(ip)) {
        logger.debug('Connecting to discovered peer:', address)
        this.connectToPeer(address, false)
        await sleep(cfg.peerDiscoverySleepMs)
      }
    }
    this.discovering = false
  }

  private sendPeerListTo(receiver: Peer) {
    const addresses = getPublicPeers()
      .filter((peer) => peer !== receiver)
      .map((peer) => peer.address)
    if (addresses.length > 0) {
      const data = { peers: addresses }
      this.wsSend(receiver.ws, { type: 'PEER_LIST', data, private: true })
    }
  }
}

/** A repeated message keeps its timestamp */
const encode = (message: Message | FullMessage) =>
  JSON.stringify({ timestamp: Date.now(), ...message })

/** Peers which share their address with others */
const getPublicPeers = () => peers.getAllPeers().filter((p) => p.isPublic)

/** Split ip:port or host:port - returns undefined for bad input */
const parseAddress = (address: string) => {
  try {
    const url = new URL(`wss://${address}`)
    // URL removes the default port
    return { url, ip: normalizeIP(url.hostname), port: Number(url.port) || 443 }
  } catch {
    return undefined
  }
}

export const p2pNetwork = new P2PNetwork()
