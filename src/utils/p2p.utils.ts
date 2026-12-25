import { config } from '@/core/config'
import { FullMessage } from '@/network/zodSchemas'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import axios from 'axios'
import { Agent } from 'https'
import { BlockList, isIPv6 } from 'net'

/** Return true if the peer address is accessible at /status
 * - the peer controls the reply, so limit its time and size and don't follow redirects
 * @param address - without https://
 */
export const checkPeerStatus = async (
  address: string,
  timeout = 2000
): Promise<boolean> => {
  try {
    const res = await axios.get(`https://${address}/status`, {
      httpsAgent: new Agent({ rejectUnauthorized: false }),
      signal: AbortSignal.timeout(timeout),
      maxContentLength: 10_000,
      maxRedirects: 0,
    })
    return res.data.status === 'OK'
  } catch {
    return false
  }
}

// Arbitary number which the messages are still considered valid
const MAX_VALID_TIME = config.network.message.maxAgeMs

/** Deterministic JSON serialization for hashing (object keys sorted recursively) */
export const canonicalJsonStringify = (value: unknown): string => {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map(normalize)
    }
    if (input && typeof input === 'object') {
      const obj = input as Record<string, unknown>
      const sortedKeys = Object.keys(obj).sort()
      const normalized: Record<string, unknown> = {}
      for (const key of sortedKeys) {
        normalized[key] = normalize(obj[key])
      }
      return normalized
    }
    return input
  }

  return JSON.stringify(normalize(value))
}

/** True if the clocks differ too much or the message was on the way for too long */
export const isStale = (message: FullMessage) =>
  Math.abs(Date.now() - message.timestamp) > MAX_VALID_TIME

/** Verify the hash of the message */
export const messageChecksum = (message: FullMessage) => {
  try {
    const jsonMsg: any = { ...message }
    if (
      !Object.hasOwn(jsonMsg, 'type') ||
      !Object.hasOwn(jsonMsg, 'hash') ||
      !Object.hasOwn(jsonMsg, 'timestamp')
    ) {
      return false
    }
    const hash = jsonMsg.hash
    delete jsonMsg.hash
    const newHash = messageHash(canonicalJsonStringify(jsonMsg))
    if (hash !== newHash) {
      return false
    }
    return true
  } catch {
    return false
  }
}

/** Return first 16 hex of sha256 hash of a message */
export const messageHash = (message: string) => {
  return (<string>sha256String(message)).substring(0, 16)
}

/** sha256 that takes regular string as input - by default return hex string */
export const sha256String = (data: string, hex = true) => {
  const encoded = new TextEncoder().encode(data)
  return hex ? bytesToHex(sha256(encoded)) : sha256(encoded)
}

// Ranges which are not reachable from the internet
const privateRanges = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  privateRanges.addSubnet(net, prefix, 'ipv4')
}
for (const [net, prefix] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
] as const) {
  privateRanges.addSubnet(net, prefix, 'ipv6')
}

/** Expects the output of normalizeIP() */
export const isPrivateIP = (ip: string) =>
  privateRanges.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4')

/** One form for each address: no brackets, no zone, no IPv4 inside IPv6 */
export const normalizeIP = (ip: string) =>
  ip.replace(/^\[|\]$|%.*$/g, '').replace(/^::ffff:(?=\d+\.)/i, '')

/** Same IPv4 address or same IPv6 /64, which is what one machine usually gets */
export const isSameNetwork = (ip: string, other: string) => {
  if (!isIPv6(ip) || !isIPv6(other)) {
    return ip === other
  }
  const network = new BlockList()
  network.addSubnet(ip, 64, 'ipv6')
  return network.check(other, 'ipv6')
}
