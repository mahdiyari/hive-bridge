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
      throw new Error(
        `${name} in .env has a node which is not a http(s):// URL`,
      )
    }
    nodes.set(new URL(node).host, node)
  }
  return nodes.size ? [...nodes.values()] : undefined
}

/** More than half of the nodes must agree, so a few bad ones can't lie to us */
export const majority = (nodes: string[]) => Math.floor(nodes.length / 2) + 1

const hiveNodes = getNodes('HIVE_NODES')
const baseNodes = getNodes('BASE_NODES')

export const config = {
  general: {
    logLevel: getEnv('LOG_LEVEL')?.toLowerCase(),
    host: getEnv('HOST') || '::',
    // Something else than a number stops the node when it opens the port
    port: Number(getEnv('PORT') || 3018),
    knownPeers: getList('PEERS'),
    minimumWrapAmount: 10, // 10 HIVE/HBD
    // Of every deposit, rounded up to the next 0.001. It stays in the treasury. The operators
    // sign the rest, so all of them need the same number. To change it, apply the new one only
    // from a Hive block on, because a restart signs the deposits of the last 30 days again
    wrapFeePerMille: 3, // 0.3%
    // A deposit can be minted for this long. The operators sign the end of it, so all of
    // them need the same number
    mintPeriod: 30 * 24 * 60 * 60 * 1000, // 30 days in ms
    // A node which starts doesn't pay older burns, because someone could have paid them by
    // hand with another memo. See the README before you change it
    burnCutoff: 8 * 24 * 60 * 60 * 1000, // 8 days in ms
    /** A node which starts reads the deposits, burns and payouts of this time */
    get historyDepth() {
      return Math.max(this.mintPeriod, this.burnCutoff)
    },
  },
  hive: {
    treasury: 'bridge4',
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
      // Transaction expiration for payouts (max currently 24 hours)
      expirationMs: 86_300_000,
    },
  },
  base: {
    // Before you set it to false, also set another treasury above. The contracts can have the
    // same address on both chains, and then old payouts look like the ones of new burns
    testing: true,
    // What the nodes must be able to do is in .env.example
    sepolia: {
      chainId: 84532,
      contract: {
        // The node doesn't start until all of it is set. To replace a contract, follow the
        // steps in the README, because with only a new address a deposit can be minted on
        // the old and the new one
        hive: '0x4e2438c0D05011ed5f220BF16775CE812efFB71a',
        hiveGenesis: 112986247,
        hbd: '0xED3b12EB739A51417EAAD1A81B6190714F10F9d7',
        hbdGenesis: 112986247,
      },
      nodes: baseNodes ?? [
        'https://sepolia.base.org',
        'https://base-sepolia-rpc.publicnode.com',
        'https://base-sepolia-testnet.api.pocket.network',
        'https://84532.rpc.thirdweb.com',
        'https://base-sepolia.rpc.sentio.xyz',
      ],
    },
    mainnet: {
      chainId: 8453,
      contract: {
        hive: '0x0000',
        hiveGenesis: Infinity,
        hbd: '0x0000',
        hbdGenesis: Infinity,
      },
      // Dead nodes agree with nobody, so they make the majority weaker
      nodes: baseNodes ?? [
        'https://mainnet.base.org',
        'https://base-rpc.publicnode.com',
        'https://base.api.pocket.network',
        'https://base.drpc.org',
        'https://base.public.blockpi.network/v1/rpc/public',
      ],
    },
    /** Optional, a node with it sends the mints */
    gasKey: getEnv('BASE_GAS_KEY'),
    // Constants, because the priority fee is always paid in full, and a lying node could empty
    // the key with it. In December 2026 the price was 0.005 gwei. Above the maximum the mints
    // wait, and with it one costs about 2 cents
    maxFeePerGas: 50_000_000, // 0.05 gwei
    maxPriorityFeePerGas: 1_000_000, // 0.001 gwei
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
