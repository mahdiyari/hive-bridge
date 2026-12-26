import { pendingUnwraps } from '@/core/Unwraps'
import { Wrap } from '@/core/Wrap'
import { pendingWraps } from '@/core/Wraps'
import { ethers } from 'ethers'
import { Express, Request, Response } from 'express'
import { peers } from './Peers'
import { hiveMultisigThreshold, operators } from './Operators'
import { addedChainServices } from '@/blockchain'
import { hiveService } from '@/blockchain/hive/HiveService'
import { version } from '../../package.json'
import { proposals } from '@/governance/Governance'
import { config } from '@/core/config'
import { isHiveUsername } from '@/utils/hive.utils'
import { timeUntil } from '@/utils/time.utils'

const startedAt = Date.now()
const MAX_QUERY_LIMIT = 500
const MAX_POLL_AGE = 5 * 60 * 1000

const parseNumber = (raw: unknown, fallback: number) => {
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Get the requested page of the items, which are sorted from old to new */
const paginate = <T>({ query }: Request, res: Response, items: T[]) => {
  const limit = Math.min(
    Math.max(parseNumber(query.limit, 100), 1),
    MAX_QUERY_LIMIT
  )
  const offset = Math.max(parseNumber(query.offset, 0), 0)
  const sort = query.sort === 'asc' ? 'asc' : 'desc'
  res.set({
    'X-Total-Count': items.length,
    'X-Limit': limit,
    'X-Offset': offset,
    'X-Sort': sort,
  })
  const sorted = sort === 'desc' ? items.toReversed() : items
  return sorted.slice(offset, offset + limit)
}

/** Answer with the requested page of the matching wraps */
const sendWraps = (
  req: Request,
  res: Response,
  matches: (data: Wrap['data']) => boolean
) => {
  const wraps = [...pendingWraps.getAllPendingWraps().values()].filter(
    ({ data }) => matches(data)
  )
  res.json(
    paginate(req, res, wraps).map((wrap) => ({
      msgHash: wrap.msgHash,
      data: wrap.data,
      operators: wrap.signatures.operators,
      signatures: wrap.signatures.list,
      timestamp: wrap.timestamp,
      expiration: timeUntil(wrap.timestamp + config.general.wrapCutoff),
    }))
  )
}

const countConnectedOperators = () =>
  [...operators.values()].filter((op) => op.status() === 'CONNECTED').length

const getHealth = () => {
  const last_polls: Record<string, number> = { HIVE: hiveService.lastPolledAt }
  for (const [key, chain] of Object.entries(addedChainServices)) {
    last_polls[key] = chain.lastPolledAt
  }
  const chainsAreRead = Object.values(last_polls).every(
    (time) => Date.now() - time < MAX_POLL_AGE
  )
  return {
    bridge_health:
      countConnectedOperators() >= hiveMultisigThreshold && chainsAreRead
        ? 'HEALTHY'
        : 'UNKNOWN',
    last_polls,
  }
}

const getChainDetails = () =>
  Object.entries(addedChainServices).map(([key, chainService]) => ({
    key,
    chain: chainService.name,
    symbol: chainService.symbol,
    contract: chainService.contractAddress,
    multisig_threshold: chainService.multisigThreshold,
  }))

/**
 * Setup REST API endpoints for bridge status and pending operations
 */
export const API = (app: Express) => {
  // Without it the errors have stack traces
  app.set('env', 'production')
  // Allow CORS for simple GET endpoints
  app.use((_req, res, next) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Expose-Headers':
        'X-Total-Count, X-Limit, X-Offset, X-Sort',
    })
    next()
  })

  app.get('/', (_req, res) => {
    res.json({
      version,
      server_time: Date.now(),
      uptime_ms: Date.now() - startedAt,
      chains: Object.keys(addedChainServices),
      chain_details: getChainDetails(),
      multisig_threshold: hiveMultisigThreshold,
      operators: [...operators].map(([username, op]) => ({
        username,
        status: op.status(),
      })),
      ...getHealth(),
      stats: {
        pending_wraps: pendingWraps.getAllPendingWraps().size,
        pending_unwraps: pendingUnwraps.getAllUnwraps().size,
        connected_peers: peers.getAllPeers().length,
        connected_operators: countConnectedOperators(),
        total_operators: operators.size,
      },
      config: {
        minimum_wrap_amount: config.general.minimumWrapAmount,
        hive_treasury: config.hive.treasury,
        operator_timeout_ms: config.network.operators.timeout,
      },
    })
  })

  app.get('/status', (_req, res) => {
    res.json({
      status: 'OK',
      timestamp: Date.now(),
      uptime_ms: Date.now() - startedAt,
      ...getHealth(),
    })
  })

  app.get('/pending-hive-wraps', (req, res) => {
    sendWraps(req, res, () => true)
  })

  app.get('/pending-hive-wraps/:usernameOrAddress', (req, res) => {
    const userOrAddress = req.params.usernameOrAddress
    if (userOrAddress.startsWith('0x')) {
      if (!ethers.isAddress(userOrAddress)) {
        return res.status(400).json({ error: 'Invalid Ethereum address' })
      }
      const address = ethers.getAddress(userOrAddress)
      return sendWraps(req, res, (data) => data.address === address)
    }
    const username = userOrAddress.toLowerCase()
    if (!isHiveUsername(username)) {
      return res.status(400).json({ error: 'Invalid Hive username' })
    }
    sendWraps(req, res, (data) => data.username === username)
  })

  app.get('/pending-hive-unwraps', (_req, res) => {
    const unwraps = [...pendingUnwraps.getAllUnwraps()].map(([id, unwrap]) => ({
      id,
      trxHash: unwrap.burn.trx,
      txId: unwrap.txId,
      timestamp: unwrap.timestamp,
      operators: unwrap.signatures.operators,
      signatures: unwrap.signatures.size,
      required_signatures: hiveMultisigThreshold,
      ready_to_broadcast: unwrap.signatures.size >= hiveMultisigThreshold,
    }))
    res.json(unwraps)
  })

  app.get('/peers', (_req, res) => {
    res.json(
      peers.getAllPeers().map(({ id, address, isPublic }) => ({
        id,
        address,
        isPublic,
      }))
    )
  })

  app.get('/proposals', (_req, res) => {
    const result = [...proposals.values()].map((proposal) => ({
      proposalKey: proposal.proposalKey,
      chain: proposal.chain,
      method: proposal.method,
      target: proposal.target,
      nonce: proposal.nonce,
      blockNum: proposal.blockNum,
      createdAt: proposal.createdAt,
      votes_collected: proposal.signatures.size,
      votes_required: proposal.requiredVotes,
      signatures: Object.fromEntries(
        [...proposal.signatures].map(([name, { signature }]) => [
          name,
          signature,
        ])
      ),
    }))
    res.json(result)
  })

  app.get('/config', (_req, res) => {
    res.json({
      minimum_wrap_amount: config.general.minimumWrapAmount,
      hive_treasury: config.hive.treasury,
      hive_multisig_threshold: hiveMultisigThreshold,
      chains: getChainDetails(),
    })
  })
}
