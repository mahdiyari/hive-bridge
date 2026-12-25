import { randomUUID } from 'node:crypto'
import { EventDetail, PeerMessageEvent } from '../types/network.types'
import express from 'express'
import { createServer as createSecureServer } from 'node:https'
import { WebSocketServer, WebSocket } from 'ws'
import { startListening } from './startListening'
import { config } from '@/core/config'
import { peers } from './Peers'
import { operators } from './Operators'
import {
  canonicalJsonStringify,
  isPrivateIP,
  isSameNetwork,
  isStale,
  messageHash,
  normalizeIP,
} from '@/utils/p2p.utils'
import { logger } from '@/utils/logger'
import { API } from './API'
import { messageList } from './messageList'
import { messageParser } from './messageParser'
import { generateSelfSignedCert } from '@/utils/ssl.utils'
import { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { sleep } from '@/utils/time.utils'
import { checkVersion } from './checkVersion'
import { FullMessage, Message } from './zodSchemas'

class P2PNetwork {
  // Configuration object
  private readonly cfg = {
    heartbeatInterval: config.network.p2p.heartbeatInterval,
    maxPeers: config.network.p2p.maxPeers,
    messageRateLimit: config.network.p2p.messageRateLimit,
    handshakeTimeout: config.network.p2p.handshakeTimeout,
    peerCheckInterval: config.network.p2p.peerCheckInterval,
    maxMessageSize: config.network.p2p.maxMessageSize,
    peerDiscoverySleepMs: config.network.p2p.peerDiscoverySleepMs,
    minimumPublicPeers: 3,
    maxPerNetwork: 3,
    maxBufferedBytes: 1024 * 1024, // 1 MB
  }

  private knownPeers: string[] = []
  /** IP of every open incoming connection, also before the handshake */
  private readonly incoming: Map<WebSocket, string> = new Map()
  private discovering = false
  /** Messages received from each connection */
  private readonly messageCount: Map<WebSocket, number> = new Map()
  private port: number
  /** Randomly generated uuidv4 */
  private myId: string
  private event = new EventTarget()

  constructor() {
    this.knownPeers =
      config.general.knownPeers?.split(/,\s?/).filter(Boolean) || []
    this.port = config.general.port
    this.myId = randomUUID()
  }

  /** Start the P2P network */
  public start() {
    this.startServer().then(() => {
      this.connectToKnownPeers()
      this.handlePeerList()
      this.initiateHeartbeat()
    })
    // Use this to rate limit messages received
    setInterval(() => {
      for (const [ws, count] of this.messageCount) {
        if (count > this.cfg.messageRateLimit) {
          this.messageCount.set(ws, count - this.cfg.messageRateLimit)
        } else {
          this.messageCount.delete(ws)
        }
      }
    }, 1_000)

    setInterval(() => {
      this.checkPeers()
    }, this.cfg.peerCheckInterval)
  }

  /** Receive messages from the P2P network */
  public onMessage(cb: (detail: EventDetail) => void | Promise<void>) {
    this.event.addEventListener('peerMessage', async (e) => {
      const { detail } = e as PeerMessageEvent
      try {
        await cb(detail)
      } catch (err) {
        // Peers can send anything, a bad message must not stop the node
        logger.debug('Failed to handle a message from', detail.sender, err)
      }
    })
  }

  /** Prepare and send the message to all peers except the exception -
   * @param exception The peer who originally sent this message to us -
   * We don't want to send it back there again
   */
  public sendMessage(message: Message | FullMessage, exception?: string) {
    // Encode once, otherwise peers get different hashes of the same message
    const encodedMsg = this.encode(message)
    for (const peer of peers.getAllPeers()) {
      if (peer.id !== exception) {
        this.send(peer.ws, encodedMsg)
      }
    }
  }

  public wsSend = (ws: WebSocket, msg: Message) => {
    this.send(ws, this.encode(msg))
  }

  /** Add timestamp and hash to the message unless it is a repeat */
  private encode(msg: Message | FullMessage) {
    let fullMessage: FullMessage
    if ('hash' in msg) {
      fullMessage = msg
    } else {
      const timestamp = Date.now()
      const hash = messageHash(canonicalJsonStringify({ ...msg, timestamp }))
      fullMessage = { ...msg, timestamp, hash }
    }
    peers.addMessage(fullMessage.hash, fullMessage.timestamp)
    return JSON.stringify(fullMessage)
  }

  private send(ws: WebSocket, encodedMsg: string) {
    if (ws.readyState !== WebSocket.OPEN) {
      logger.debug('WebSocket connection is not open. Removing the peer.')
      ws.close()
      return
    }
    if (ws.bufferedAmount > this.cfg.maxBufferedBytes) {
      logger.debug('Peer is not reading its messages. Removing the peer.')
      ws.terminate()
      return
    }
    ws.send(encodedMsg)
  }

  /** Start listening for incoming connections */
  private async startServer() {
    const app = express()
    // Start API
    API(app)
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
      maxPayload: config.network.p2p.maxMessageSize,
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
    this.handleHandshake(ws, ip, true, known)
  }

  private isKnownHost(ip: string) {
    return this.knownPeers.some((address) => parseAddress(address)?.ip === ip)
  }

  private hasRoomFor(ip: string) {
    if (this.incoming.size >= this.cfg.maxPeers * 2) {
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
    return sameNetwork.length < this.cfg.maxPerNetwork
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
        maxPayload: config.network.p2p.maxMessageSize,
        allowSynchronousEvents: false,
      })
      this.handleHandshake(ws, ip, false, known, port)
    } catch {
      logger.debug(`Failed to connect to peer ${peerAddress}`)
    }
  }

  private handleHandshake(
    ws: WebSocket,
    ip: string,
    incoming: boolean,
    known: boolean,
    port?: number
  ) {
    let handshaken = false
    // Timeout if not handshaken
    const timeoutTimer = setTimeout(() => {
      if (!handshaken) {
        if (known && !incoming) {
          logger.warning(
            `Known peer ${ip}:${port} doesn't answer. If it is online, check the clock of this system`
          )
        }
        ws.terminate()
      }
    }, this.cfg.handshakeTimeout)

    ws.on('open', () => {
      if (!incoming) {
        messageList.HELLO(ws, this.myId, this.port)
      }
    })
    ws.on('error', (e) => {
      logger.debug(e)
      // will close after error
    })
    ws.on('close', (e) => {
      clearTimeout(timeoutTimer)
    })
    let peerId = ''
    ws.on('message', (data) => {
      if (this.isRateLimited(ws)) {
        logger.debug('Rate limit exceeded for peer:', peerId)
        return
      }
      try {
        const message = messageParser(data.toString())
        if (isStale(message)) {
          // Could have been fresh when an honest peer repeated it so only drop it
          return logger.debug('Dropped an old message from', ip)
        }
        if (!handshaken) {
          const expectedType = incoming ? 'HELLO' : 'HELLO_ACK'
          if (message.type !== expectedType) {
            return ws.close()
          } else {
            // The message is already validated by Zod, so we can safely access the data
            if (message.type === 'HELLO') {
              peerId = message.data.peerId
              port = message.data.port
              const version = message.data.version
              if (!checkVersion(version)) {
                return ws.close()
              }
              if (peerId === this.myId) {
                return ws.close()
              }
            } else {
              // HELLO_ACK case
              const remoteId = message.data.remoteId
              if (remoteId !== this.myId) {
                return ws.close()
              }
              const version = message.data.version
              if (!checkVersion(version)) {
                return ws.close()
              }
              peerId = message.data.peerId
            }

            if (!peers.addPeer(peerId, ws, ip, port!, known)) {
              return ws.terminate()
            }
            handshaken = true
            clearTimeout(timeoutTimer)
            if (incoming) {
              messageList.HELLO_ACK(ws, this.myId, peerId)
            }
          }
        } else {
          this.handleRegularMessage(message, peerId, ws)
        }
      } catch (e) {
        logger.debug(e)
        ws.close()
      }
    })
  }

  /** Regular messages after the initial handshake will be handled here */
  private handleRegularMessage(
    message: FullMessage,
    peerId: string,
    ws: WebSocket
  ) {
    try {
      // If we have already seen this message, ignore it
      if (peers.messageSeen(message.hash)) {
        return
      }
      peers.addMessage(message.hash, message.timestamp)
      const messageEvent = new CustomEvent('peerMessage', {
        detail: <EventDetail>{
          type: 'peerMessage',
          data: message,
          sender: peerId,
        },
      })
      // startListening repeats it to other peers if it is valid
      this.event.dispatchEvent(messageEvent)
    } catch {
      logger.debug('malformed message from', peerId)
      // Remove the peer on malformed message?
      ws.close()
    }
  }

  private isRateLimited(ws: WebSocket) {
    const count = this.messageCount.get(ws) || 0
    if (count > this.cfg.messageRateLimit) {
      return true
    }
    this.messageCount.set(ws, count + 1)
    return false
  }

  /** Verifying a signature is slow so an invalid one costs a peer 20 messages */
  public penalize(peerId: string) {
    const ws = peers.getWS(peerId)
    if (ws) {
      this.messageCount.set(ws, (this.messageCount.get(ws) || 0) + 20)
    }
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

  // Operators send a heartbeat message every heartbeatInterval
  private initiateHeartbeat() {
    const USERNAME = config.hive.operator.username
    const ACTIVE_KEY = config.hive.operator.activeKey
    if (!USERNAME || !ACTIVE_KEY) {
      return
    }
    setInterval(async () => {
      messageList.HEARTBEAT(this.myId)
      // Set our own operator's lastSeen
      operators.get(USERNAME)?.updateLastSeen()
    }, this.cfg.heartbeatInterval)
  }

  private checkPeers() {
    const publicPeers = peers.getPublicPeers()
    const privatePeers = peers.getPrivatePeers()
    this.pruneExcessPeers(privatePeers)
    this.pruneExcessPeers(publicPeers)
    // Other peers can all be the same person, so always stay with the known ones
    this.connectToKnownPeers()
    if (publicPeers.length < this.cfg.minimumPublicPeers) {
      messageList.REQUEST_PEERS()
    }
  }

  /** Remove random peers if we have too many */
  private pruneExcessPeers(allPeers: Array<{ id: string; known: boolean }>) {
    const peerList = allPeers.filter((peer) => !peer.known)
    if (peerList.length <= this.cfg.maxPeers) {
      return
    }
    const peersToRemove = peerList.length - this.cfg.maxPeers
    const indices = getRandomUniqueNumbers(
      0,
      peerList.length - 1,
      peersToRemove
    )
    // Send our peer list to the target peer before disconnecting them
    // So they can connect to other peers
    indices.forEach(async (index) => {
      const peerId = peerList[index].id
      this.sendPeerListTo(peerId)
      await sleep(2000)
      logger.debug('Pruning excess peer:', peerId)
      peers.removePeer(peerId)
    })
  }

  private handlePeerList() {
    this.onMessage(async (detail) => {
      const msg = detail.data
      const sender = detail.sender
      if (msg.type === 'PEER_LIST') {
        // Zod validation ensures msg.data.peers exists and is properly formatted
        const receivedPeers = msg.data.peers
        // Peers can send a list anytime, so use one at a time and only if needed
        if (
          this.discovering ||
          receivedPeers.length > this.cfg.maxPeers * 2 ||
          peers.getPublicPeers().length >= this.cfg.minimumPublicPeers
        ) {
          return
        }
        this.discovering = true
        for (const address of receivedPeers) {
          if (peers.getAllPeers().length >= this.cfg.maxPeers * 2) {
            break
          }
          const ip = parseAddress(address)?.ip
          if (ip && isIP(ip) && !isPrivateIP(ip)) {
            logger.debug('Connecting to discovered peer:', address)
            this.connectToPeer(address, false)
            await sleep(this.cfg.peerDiscoverySleepMs)
          }
        }
        this.discovering = false
      } else if (msg.type === 'REQUEST_PEERS') {
        this.sendPeerListTo(sender)
      }
    })
  }

  private sendPeerListTo(peerId: string) {
    const pubPeers = peers.getPublicPeers()
    if (pubPeers.length === 0) {
      return
    }
    const addresses: string[] = []
    pubPeers.forEach((peer) => {
      // Filter out the senders address
      if (peer.id !== peerId) {
        addresses.push(peer.address)
      }
    })
    if (addresses.length === 0) {
      return
    }
    const ws = peers.getWS(peerId)
    if (ws) {
      messageList.PEER_LIST(ws, addresses)
    }
  }
}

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

/** Select random unique indices from a range */
function getRandomUniqueNumbers(
  start: number,
  end: number,
  count: number
): number[] {
  const result: number[] = []
  const available = new Set(
    Array.from({ length: end - start + 1 }, (_, i) => i + start)
  )

  while (result.length < count && available.size > 0) {
    const arr = Array.from(available)
    const index = Math.floor(Math.random() * arr.length)
    const value = arr[index]
    result.push(value)
    available.delete(value)
  }

  return result
}

export const p2pNetwork = new P2PNetwork()
startListening()
