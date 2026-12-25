import { WebSocket } from 'ws'
import { logger } from '@/utils/logger'
import { checkPeerStatus } from '@/utils/p2p.utils'
import { isIPv6 } from 'net'

class Peer {
  public isPublic = false
  constructor(
    public id: string,
    public ws: WebSocket,
    public ip: string,
    public port: number,
    /** Listed in PEERS - never removed to make room for others */
    public known: boolean
  ) {
    this.checkPublic()
  }

  get address() {
    return `${isIPv6(this.ip) ? `[${this.ip}]` : this.ip}:${this.port}`
  }

  // Maybe do ping/pong in an interval and disconnect if not seen recently?
  // Don't think it's necessary
  // Maybe if there are network problems later

  private checkPublic() {
    checkPeerStatus(this.address).then((res) => {
      this.isPublic = res
    })
  }
}

class Peers {
  private MESSAGE_LIFESPAN = 10_000 // 10s
  private peers: Map<string, Peer> = new Map()
  /** Timestamps of the seen messages by hash */
  private messages: Map<string, number> = new Map()

  constructor() {
    setInterval(() => {
      // Remove older messages
      this.messages.forEach((timestamp, key) => {
        if (Date.now() - timestamp > this.MESSAGE_LIFESPAN) {
          this.messages.delete(key)
        }
      })
      this.peers.forEach((peer, key) => {
        if (peer.ws.readyState !== WebSocket.OPEN) {
          logger.debug('Removing CLOSED peer:', key)
          this.removePeer(key)
        }
      })
    }, 5_000)
  }

  public getWS(id: string) {
    return this.peers.get(id)?.ws
  }

  /** Returns false if we are already connected to this peer */
  public addPeer(
    id: string,
    ws: WebSocket,
    ip: string,
    port: number,
    known = false
  ) {
    const peer = this.peers.get(id)
    if (peer) {
      // Anyone can claim the id of a known peer, so the real one replaces it
      if (!known || peer.known) {
        return false
      }
      peer.ws.terminate()
    }
    this.peers.set(id, new Peer(id, ws, ip, port, known))
    logger.debug('New peer added:', id)
    return true
  }

  public removePeer(id: string) {
    if (!id) {
      return
    }
    try {
      const peer = this.peers.get(id)
      peer?.ws.close()
    } catch {
      // The connection might been already closed
    } finally {
      logger.debug('Removed peer:', id)
      this.peers.delete(id)
    }
  }

  /** Peers that are publicly accessible from the internet */
  public getPublicPeers(): Peer[] {
    const publicPeers: Peer[] = []
    this.peers.forEach((peer) => {
      if (peer.isPublic) {
        publicPeers.push(peer)
      }
    })
    return publicPeers
  }

  /** Peers that are not accessible from the internet */
  public getPrivatePeers(): Peer[] {
    const privatePeers: Peer[] = []
    this.peers.forEach((peer) => {
      if (!peer.isPublic) {
        privatePeers.push(peer)
      }
    })
    return privatePeers
  }

  /** All connected peers */
  public getAllPeers(): Peer[] {
    return Array.from(this.peers.values())
  }

  public messageSeen(hash: string) {
    return this.messages.has(hash)
  }

  public addMessage(hash: string, timestamp: number) {
    this.messages.set(hash, timestamp)
  }
}

export const peers = new Peers()
