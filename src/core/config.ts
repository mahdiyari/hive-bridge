import { configDotenv } from 'dotenv'

// Some systems set USERNAME themselves, so .env must win
configDotenv({ quiet: true, override: true })

const getEnv = (name: string) => {
  return process.env[name]?.replaceAll('"', '').trim()
}

const getList = (name: string) => [
  ...new Set(getEnv(name)?.split(/,\s*/).filter(Boolean)),
]

/** One node per host, because the same one written twice would have two votes */
const getNodes = (name: string) => {
  const nodes: Map<string, string> = new Map()
  for (const node of getList(name)) {
    // Without https:// the part before a port is read as the protocol
    if (!/^https?:/i.test(node) || !URL.canParse(node)) {
      throw new Error(`${name} in .env has a node which is not a http(s):// URL`)
    }
    nodes.set(new URL(node).host, node)
  }
  return nodes.size ? [...nodes.values()] : undefined
}

/** More than half of the nodes must agree, so a few bad ones can't lie to us */
export const majority = (nodes: string[]) => Math.floor(nodes.length / 2) + 1

// Operators should set their own nodes: if everyone asks the same nodes then
// whoever controls those can fool all the operators at once
const hiveNodes = getNodes('HIVE_NODES')
const ethNodes = getNodes('ETH_NODES')

export const config = {
  general: {
    logLevel: getEnv('LOG_LEVEL')?.toLowerCase(),
    host: getEnv('HOST') || '::',
    // Something else than a number stops the node when it opens the port
    port: Number(getEnv('PORT') || 3018),
    knownPeers: getList('PEERS'),
    minimumWrapAmount: 10, // 10 HIVE/HBD
    // A deposit can be claimed for this long. The operators sign the end of it, so all of
    // them need the same number
    claimPeriod: 30 * 24 * 60 * 60 * 1000, // 30 days in ms
    // A node which starts doesn't pay older burns, because someone could have paid them by
    // hand with another memo. See the README before you change it
    burnCutoff: 8 * 24 * 60 * 60 * 1000, // 8 days in ms
    /** A node which starts reads the deposits, claims, burns and payouts of this time */
    get historyDepth() {
      return Math.max(this.claimPeriod, this.burnCutoff)
    },
  },
  hive: {
    treasury: 'bridge4',
    // The majority must agree
    nodes: hiveNodes ?? [
      'https://api.hive.blog',
      'https://rpc.mahdiyari.info',
      'https://techcoderx.com',
      'https://hiveapi.actifit.io',
      'https://api.c0ff33a.uk',
      'https://api.openhive.network',
      'https://api.syncad.com',
    ],
    operator: {
      username: getEnv('USERNAME'),
      activeKey: getEnv('ACTIVE_KEY'),
    },
    transaction: {
      // Transaction expiration for unwraps (max currently 24 hours)
      expirationMs: 86_300_000,
    },
  },
  eth: {
    testing: true,
    // Nodes must:
    // - have the events of the last 33 days
    // - allow at least 1,000 blocks per request. With less a start can take hours
    // - have a blockTimestamp in the events (Geth 1.16, Nethermind 1.35, Besu 25.11,
    //   Erigon 3.2.2 or newer)
    // Testing on sepolia
    sepolia: {
      chainId: 11155111,
      contract: {
        // Deposits and proposals of a contract from before its genesis are ignored. To
        // replace a contract, first pause the old one for good. Only then set the new
        // address, with the newest Hive block as genesis. Otherwise a deposit can be
        // claimed on both, because the old nodes still sign for the old one. Then settle by
        // hand what is still open on the old one: its deposits, and the last burns, which
        // wait for the end of the pause in /pending-hive-unwraps
        // The node doesn't start until all of it is set
        hive: '0x0000',
        hiveGenesis: Infinity,
        hbd: '0x0000',
        hbdGenesis: Infinity,
      },
      // The majority must agree. The one of pocket sometimes refuses requests or old
      // blocks, but the other free ones refuse much more or allow only 100 blocks
      nodes: ethNodes ?? [
        'https://sepolia.gateway.tenderly.co',
        'https://eth-sepolia-testnet.api.pocket.network',
        'https://rpc.sepolia.ethpandaops.io',
      ],
    },
    mainnet: {
      chainId: 1,
      contract: {
        // The node doesn't start until all of it is set
        hive: '0x0000',
        hiveGenesis: Infinity,
        hbd: '0x0000',
        hbdGenesis: Infinity,
      },
      // The majority must agree, so dead nodes in this list make it weaker
      // There are also other free rpc nodes like Infura but require registration
      nodes: ethNodes ?? [
        'https://mainnet.gateway.tenderly.co',
        'https://eth.api.pocket.network',
        'https://public-eth.nownodes.io',
        'https://rpc.mevblocker.io/fast',
      ],
    },
    /** The one we use */
    get network() {
      return this.testing ? this.sepolia : this.mainnet
    },
  },
  network: {
    p2p: {
      heartbeatInterval: 20_000, // 20 seconds
      maxPeers: 18,
      messageRateLimit: 100, // per second
      handshakeTimeout: 5_000, // 5 seconds
      peerCheckInterval: 60_000, // 1 minute on average
      pingInterval: 30_000, // 30 seconds, a busy node can need several to answer
      peerDiscoverySleepMs: 500,
      maxMessageSize: 1024 * 10, // 10 KB
      maxBufferedBytes: 1024 * 1024, // 1 MB
      minimumPublicPeers: 3,
      maxPerNetwork: 3, // Incoming connections
    },
    operators: {
      timeout: 50_000, // 50 seconds, so one heartbeat can be lost
      updateInterval: 60_000, // 1 minute
    },
    message: {
      maxAgeMs: 8_000, // 8 seconds
    },
  },
}
