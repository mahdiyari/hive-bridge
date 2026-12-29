import { pendingUnwraps } from '@/core/Unwraps'
import { Wrap } from '@/core/Wrap'
import { pendingWraps } from '@/core/Wraps'
import { ethers } from 'ethers'
import { ErrorRequestHandler, Express, Request, Response } from 'express'
import { peers } from './Peers'
import { hiveMultisigThreshold, operators, operatorsReadAt } from './Operators'
import { addedChainServices, isUpToDate, MAX_POLL_AGE } from '@/blockchain'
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
// A burn or mint needs up to 33 minutes to be final, and some more until we paid or saw it
const MAX_AGE = 60 * 60 * 1000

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
  const wraps = [...pendingWraps.wraps.values()]
    .filter(({ data }) => matches(data))
    // The two contracts are read separately, so they are not in order
    .sort((a, b) => a.deposit.timestamp - b.deposit.timestamp)
  res.json(
    paginate(req, res, wraps).map((wrap) => ({
      msgHash: wrap.msgHash,
      data: wrap.data,
      operators: wrap.signatures.operators,
      signatures: wrap.signatures.list,
      timestamp: wrap.deposit.timestamp,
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
  const knowsAll = isUpToDate() && Date.now() - operatorsReadAt < MAX_POLL_AGE
  // Anyone can burn to an account which doesn't exist
  const paysInTime = [...pendingUnwraps.burns.values()].every(
    ({ byHand, time }) => byHand || Date.now() - time < MAX_AGE
  )
  // After a start hundreds of old ones have no rest yet. Most of them are minted, and we ask
  // for the newest first
  const mintsInTime = [...pendingWraps.wraps.values()].every(
    ({ delay, deposit }) =>
      delay === 0 || Date.now() - deposit.timestamp < MAX_AGE
  )
  return {
    bridge_health:
      canSign && knowsAll && paysInTime && mintsInTime ? 'HEALTHY' : 'UNKNOWN',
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

export const API = (app: Express) => {
  // Every web page can read the answers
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
        pending_wraps: pendingWraps.wraps.size,
        pending_unwraps: pendingUnwraps.burns.size,
        connected_peers: peers.getAllPeers().length,
        connected_operators: countConnectedOperators(),
        total_operators: operators.size,
      },
      config: {
        minimum_wrap_amount: config.general.minimumWrapAmount,
        wrap_fee_per_mille: config.general.wrapFeePerMille,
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
        return res.status(400).json({ error: 'Invalid address' })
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
    const burns = [...pendingUnwraps.burns.values()].sort(
      (a, b) => a.time - b.time
    )
    res.json(
      paginate(req, res, burns).map(({ payout, ...burn }) => ({
        id: payout?.key ?? burn.id,
        messenger: burn.messenger,
        txId: payout?.txId,
        to: burn.to,
        amount: burn.amount,
        memo: burn.memo,
        burn_time: burn.time,
        status: burn.status,
        operators: payout?.signatures.operators ?? [],
        signatures: payout?.signatures.size ?? 0,
        required_signatures: hiveMultisigThreshold,
        ready_to_broadcast:
          !!payout &&
          payout.signatures.size >= hiveMultisigThreshold &&
          !payout.isExpired(),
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
      wrap_fee_per_mille: config.general.wrapFeePerMille,
      hive_treasury: config.hive.treasury,
      hive_multisig_threshold: hiveMultisigThreshold,
      chains: getChainDetails(),
    })
  })

  app.use(onError)
}
