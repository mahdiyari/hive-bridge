import { pendingUnwraps } from '@/core/Unwraps'
import { Wrap } from '@/core/Wrap'
import { pendingWraps } from '@/core/Wraps'
import { ethers } from 'ethers'
import { ErrorRequestHandler, Express, Request, Response } from 'express'
import { peers } from './Peers'
import { hiveMultisigThreshold, operators, operatorsReadAt } from './Operators'
import { addedChainServices } from '@/blockchain'
import { hiveService } from '@/blockchain/hive/HiveService'
import { version } from '../../package.json'
import { governance } from '@/governance/Governance'
import { config } from '@/core/config'
import { isHiveUsername } from '@/utils/hive.utils'
import { logger } from '@/utils/logger'
import { timeUntil } from '@/utils/time.utils'
import { ChainService } from '@/types/chain.types'

const startedAt = Date.now()
const MAX_QUERY_LIMIT = 500
const MAX_POLL_AGE = 5 * 60 * 1000
// Ethereum needs about 15 minutes to finalize a burn, and the payout a minute
const MAX_PAYOUT_AGE = 60 * 60 * 1000

/** Get the requested page of the items, which are sorted from old to new */
const paginate = <T>({ query }: Request, res: Response, items: T[]) => {
  const limit = Math.min(
    Math.max(Math.trunc(Number(query.limit)) || 100, 1),
    MAX_QUERY_LIMIT
  )
  const offset = Math.max(Math.trunc(Number(query.offset)) || 0, 0)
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
  const wraps = [...pendingWraps.getAllPendingWraps().values()]
    .filter(({ data }) => matches(data))
    // The two contracts are read separately, so they are not in order
    .sort((a, b) => a.timestamp - b.timestamp)
  res.json(
    paginate(req, res, wraps).map((wrap) => ({
      msgHash: wrap.msgHash,
      data: wrap.data,
      operators: wrap.signatures.operators,
      signatures: wrap.signatures.list,
      timestamp: wrap.timestamp,
      expiration: timeUntil(wrap.expiresAt),
    }))
  )
}

const countConnectedOperators = () =>
  [...operators.values()].filter((op) => op.status() === 'CONNECTED').length

/** The users can use the contract, and enough of its signers can sign for it now */
const isUsable = (chain: ChainService) => {
  const connected = (chain.signers ?? []).filter(([username, address]) => {
    const op = operators.get(username)
    return (
      op?.status() === 'CONNECTED' && chain.toAddress(op.publicKey) === address
    )
  })
  return !chain.paused && connected.length >= chain.multisigThreshold
}

/** HEALTHY means that users can use both tokens in both directions now */
const getHealth = () => {
  const last_polls: Record<string, number> = {
    OPERATORS: operatorsReadAt,
    HIVE: hiveService.knownUntil,
  }
  let canSign = countConnectedOperators() >= hiveMultisigThreshold
  for (const [key, chain] of Object.entries(addedChainServices)) {
    last_polls[key] = chain.lastPolledAt
    canSign &&= isUsable(chain)
  }
  const isUpToDate = Object.values(last_polls).every(
    (time) => Date.now() - time < MAX_POLL_AGE
  )
  // Anyone can burn to an account which doesn't exist
  const paysInTime = [...pendingUnwraps.getAllBurns().values()].every(
    ({ byHand, time }) => byHand || Date.now() - time < MAX_PAYOUT_AGE
  )
  return {
    bridge_health:
      canSign && isUpToDate && paysInTime ? 'HEALTHY' : 'UNKNOWN',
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
    paused: chainService.paused,
  }))

/** The default one logs a stack trace for every bad URL, which can fill the disk */
const onError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error.status) {
    res.status(error.status).json({ error: 'Bad request' })
  } else {
    logger.error('Failed to answer an API request:', error)
    res.status(500).json({ error: 'Internal error' })
  }
}

/**
 * Setup REST API endpoints for bridge status and pending operations
 */
export const API = (app: Express) => {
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
        pending_unwraps: pendingUnwraps.getAllBurns().size,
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

  app.get('/pending-hive-unwraps', (req, res) => {
    // The two contracts are read separately, so they are not in order
    const burns = [...pendingUnwraps.getAllBurns().values()].sort(
      (a, b) => a.time - b.time
    )
    res.json(
      paginate(req, res, burns).map(({ unwrap, ...burn }) => ({
        id: unwrap?.key ?? burn.id,
        trxHash: burn.trx,
        txId: unwrap?.txId,
        to: burn.to,
        amount: burn.amount,
        memo: burn.memo,
        burn_time: burn.time,
        status: burn.status,
        operators: unwrap?.signatures.operators ?? [],
        signatures: unwrap?.signatures.size ?? 0,
        required_signatures: hiveMultisigThreshold,
        ready_to_broadcast:
          !!unwrap &&
          unwrap.signatures.size >= hiveMultisigThreshold &&
          !unwrap.isExpired(),
      }))
    )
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
    // Everyone can send a memo, but only the ones of the signers are proposals
    const proposals = [...governance.proposals.values()].filter((p) => p.status)
    const result = proposals.map((proposal) => ({
      ...proposal.start,
      status: proposal.status,
      // With createdAt / 1000 and the signatures this is what the contract needs
      args: proposal.args,
      replaces: proposal.replaces,
      voters: proposal.voters,
      votes_collected: proposal.votes.length,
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

  app.use(onError)
}
