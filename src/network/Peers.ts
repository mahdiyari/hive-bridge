import { WebSocket } from 'ws'
import { logger } from '@/utils/logger'
import { checkPeerStatus, isPrivateIP } from '@/utils/p2p.utils'
import { isIPv6 } from 'node:net'

/** A connection after the handshake */
export class Peer {
  /** Accessible from the internet */
  public isPublic = false
  /** Answered the last ping */
  public alive = true
  constructor(
    public readonly id: string,
    public readonly ws: WebSocket,
    public readonly ip: string,
    public readonly port: number,
    /** Listed in PEERS - never removed to make room for others */
    public readonly known: boolean
  ) {
    // Docker can show its gateway as the address of every peer, which leads to ourselves
    if (!isPrivateIP(ip)) {
      checkPeerStatus(this.address).then((res) => {
        this.isPublic = res
      })
    }
  }

  get address() {
    return `${isIPv6(this.ip) ? `[${this.ip}]` : this.ip}:${this.port}`
  }
}

class Peers {
  private readonly peers: Map<string, Peer> = new Map()

  /** Returns undefined if we are already connected to this peer */
  public addPeer(
    id: string,
    ws: WebSocket,
    ip: string,
    port: number,
    known = false
  ) {
    const existing = this.peers.get(id)
    if (existing) {
      // Anyone can claim the id of a known peer, so the real one replaces it
      if (!known || existing.known) {
        return
      }
      existing.ws.terminate()
    }
    const peer = new Peer(id, ws, ip, port, known)
    this.peers.set(id, peer)
    logger.debug('New peer added:', id)
    return peer
  }

  /** Call it when the connection is closed */
  public removePeer(peer: Peer) {
    // It can be replaced already
    if (this.peers.get(peer.id) === peer) {
      this.peers.delete(peer.id)
      logger.debug('Removed peer:', peer.id)
    }
  }

  /** All connected peers */
  public getAllPeers() {
    return [...this.peers.values()]
  }
}

export const peers = new Peers()
