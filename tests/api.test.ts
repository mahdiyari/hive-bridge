import assert from 'node:assert/strict'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { ethers } from 'ethers'
import express from 'express'
import { wrappedHive } from '@/blockchain/base/contract'
import {
  addPayout,
  addProposal,
  addressOf,
  addWrap,
  baseKeyOf,
  BaseMock,
  burnId,
  HiveMock,
  keyOf,
  startMocks,
  travel,
} from './mock'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
// Hive needs one signature and the contracts two
const hive = new HiveMock(['op1', 'op2'], 1, ['alice'])
const base = new BaseMock()
base.signers = [['op1', addressOf('op1')]]
await startMocks(hive, base)
const { API } = await import('@/network/API')
const { operators, startOperators } = await import('@/network/Operators')
const { addedChainServices } = await import('@/blockchain')
const { hiveService } = await import('@/blockchain/hive/HiveService')
const { peers } = await import('@/network/Peers')
const { pendingUnwraps } = await import('@/core/Unwraps')
const { pendingWraps } = await import('@/core/Wraps')
const { logger } = await import('@/utils/logger')
const { timeUntil } = await import('@/utils/time.utils')
await startOperators()

const app = express()
app.get('/bug', () => {
  throw new Error('a bug')
})
API(app)
const server = http.createServer(app).listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const get = async (path: string): Promise<any> =>
  (await fetch(url + path)).json()

test('healthy only when wraps and payouts can work', async (t) => {
  const health = async () => (await get('/status')).bridge_health
  const services = Object.values(addedChainServices)
  const pollAll = async () => {
    for (const service of services) await (service as any).poll()
  }
  const onlyOp1 = base.signers
  t.after(() => (base.signers = onlyOp1))
  base.signers = ['op1', 'op2'].map((name) => [name, addressOf(name)])
  const { nodes, poll } = hiveService as any
  const [op1, op2] = operators.values()
  op1.lastHeartbeat = op2.lastHeartbeat = Date.now()
  await Promise.all(nodes.map((node: any) => poll.call(hiveService, node)))
  // A threshold which can't be read is not 1
  const real = base.handler
  const { selector } = wrappedHive.getFunction('multisigThreshold')!
  base.handler = (method, params) => {
    if (params[0]?.data?.startsWith(selector)) throw new Error('rate limit')
    return real(method, params)
  }
  await pollAll()
  assert.equal(await health(), 'UNKNOWN')
  base.handler = real
  await pollAll()
  assert.equal(await health(), 'HEALTHY')

  // One operator is enough for Hive but not for the contracts
  op2.lastHeartbeat = 0
  assert.equal(await health(), 'UNKNOWN')
  op2.lastHeartbeat = Date.now()

  // Payouts need the operators of Hive, also if the contracts need nobody
  op1.lastHeartbeat = op2.lastHeartbeat = 0
  for (const service of services) service.multisigThreshold = 0
  assert.equal(await health(), 'UNKNOWN')
  for (const service of services) service.multisigThreshold = 2
  op1.lastHeartbeat = op2.lastHeartbeat = Date.now()

  // Connected to us, but the contracts know another key or somebody else
  const { signers } = base
  for (const other of ['op1', 'op2']) {
    base.signers = [signers[0], [other, addressOf('old')]]
    await pollAll()
    assert.equal(await health(), 'UNKNOWN')
  }
  base.signers = signers
  await pollAll()
  assert.equal(await health(), 'HEALTHY')

  addedChainServices.BASEHBD.paused = true
  assert.equal(await health(), 'UNKNOWN')
  addedChainServices.BASEHBD.paused = false

  addedChainServices.BASEHBD.lastPolledAt -= 6 * MINUTE
  assert.equal(await health(), 'UNKNOWN')
  addedChainServices.BASEHBD.lastPolledAt += 6 * MINUTE
  hiveService.knownUntil -= 6 * MINUTE
  assert.equal(await health(), 'UNKNOWN')
  hiveService.knownUntil += 6 * MINUTE

  // Also without a gas key, because the users wait for the mints of the other nodes
  await addWrap('in time', Date.now() - 0.9 * HOUR)
  assert.equal(await health(), 'HEALTHY')
  await addWrap('late', Date.now() - 1.1 * HOUR)
  assert.equal(await health(), 'UNKNOWN')
  pendingWraps.wraps.clear()

  const burn: any = await addPayout('alice')
  burn.time = Date.now() - 0.9 * HOUR
  assert.equal(await health(), 'HEALTHY')
  burn.time = Date.now() - 1.1 * HOUR
  assert.equal(await health(), 'UNKNOWN')
  // Otherwise anyone could change the health with a burn to an account which doesn't exist
  burn.byHand = true
  assert.equal(await health(), 'HEALTHY')
  pendingUnwraps.burns.clear()

  // Everything is new except the list of operators
  travel(6 * MINUTE)
  for (const op of [op1, op2]) op.lastHeartbeat = Date.now()
  hiveService.knownUntil = Date.now()
  for (const service of services) service.lastPolledAt = Date.now()
  assert.equal(await health(), 'UNKNOWN')
  // Peers use it to see if we are public
  assert.equal((await get('/status')).status, 'OK')
})

test('the remaining time is rounded and written for people', () => {
  const times: [seconds: number, text: string][] = [
    [30 * 86_400, 'in 30 days'],
    [86_400, 'in 1 day'],
    [86_399, 'in 24 hours'],
    [5400, 'in 2 hours'],
    [90, 'in 2 minutes'],
    [30, 'in 30 seconds'],
    [0, 'expired'],
    [-86_400, 'expired'],
  ]
  for (const [seconds, text] of times) {
    // Some milliseconds more, because the clock goes on
    const time = Date.now() + seconds * 1000 + (seconds > 0 ? 50 : 0)
    assert.equal(timeUntil(time), text)
  }
})

test('a bad request is answered with JSON and only our own errors are logged', async (t) => {
  // The default error handler uses the console
  const print = t.mock.method(console, 'error', () => {})
  const log = t.mock.method(logger, 'error', () => {})
  const bad = await fetch(`${url}/pending-hive-wraps/%`)
  assert.equal(bad.status, 400)
  assert.deepEqual(await bad.json(), { error: 'Bad request' })
  assert.equal(print.mock.callCount() + log.mock.callCount(), 0)
  const bug = await fetch(`${url}/bug`)
  assert.equal(bug.status, 500)
  assert.deepEqual(await bug.json(), { error: 'Internal error' })
  assert.equal(log.mock.callCount(), 1)
})

test('the lists of wraps have pages, the newest first', async () => {
  const address = '0x' + 'ab'.repeat(20)
  // The other contract can be read first
  const now = Date.now()
  for (const i of [2, 1, 3]) await addWrap(`trx${i}`, now + (i - 4) * 1000)
  const page = async (path: string) => {
    const res = await fetch(`${url}/pending-hive-wraps${path}`)
    const wraps: any = await res.json()
    return [
      res.headers.get('x-total-count'),
      ...wraps.map((w: any) => w.data.trxId),
    ]
  }
  for (const user of ['', '/Alice', `/${address}`]) {
    assert.deepEqual(await page(`${user}?limit=2`), ['3', 'trx3', 'trx2'])
    assert.deepEqual(await page(`${user}?limit=2&offset=2`), ['3', 'trx1'])
    assert.deepEqual(await page(`${user}?sort=asc&limit=1`), ['3', 'trx1'])
  }
  for (const other of ['/bob', '/0x' + '22'.repeat(20)]) {
    assert.deepEqual(await page(other), ['0'])
  }
  for (const [limit, used] of [
    ['', '100'],
    ['2.5', '2'],
    ['9999', '500'],
  ]) {
    const { headers } = await fetch(`${url}/pending-hive-wraps?limit=${limit}`)
    assert.equal(headers.get('x-limit'), used)
    // Web pages can read the answer and these headers
    assert.equal(headers.get('access-control-allow-origin'), '*')
    assert.match(headers.get('access-control-expose-headers')!, /X-Limit/)
  }
})

test('a wrap has everything to mint it by hand', async () => {
  const wrap = await addWrap('newest')
  const signature = baseKeyOf('op1').sign(wrap.msgHash).serialized
  await wrap.addSignature('op1', signature)
  const [{ data, signatures, expiration }] = await get(
    '/pending-hive-wraps/alice'
  )
  assert.equal(expiration, 'in 30 days')
  assert.deepEqual(signatures, [signature])
  assert.deepEqual(data, {
    chainName: 'BASE',
    symbol: 'HIVE',
    address: ethers.getAddress('0x' + 'ab'.repeat(20)),
    amount: 9970,
    fee: 30,
    trxId: 'newest',
    opInTrx: 0,
    deadline: wrap.timestamp / 1000 + 30 * 86_400,
    contract: addedChainServices.BASEHIVE.contractAddress,
    username: 'alice',
  })
})

test('the fields which others read are still there', async () => {
  peers.addPeer('peer', { send() {} } as any, '127.0.0.1', 1)
  const root = await get('/')
  const settings = await get('/config')
  const [wrap] = await get('/pending-hive-wraps')
  for (const [answer, fields] of [
    [
      root,
      'version server_time uptime_ms chains chain_details multisig_threshold operators bridge_health last_polls stats config',
    ],
    [
      root.chain_details[0],
      'key chain symbol contract multisig_threshold paused',
    ],
    [root.operators[0], 'username status'],
    [
      root.stats,
      'pending_wraps pending_unwraps connected_peers connected_operators total_operators',
    ],
    [
      root.config,
      'minimum_wrap_amount wrap_fee_per_mille hive_treasury operator_timeout_ms',
    ],
    [
      settings,
      'minimum_wrap_amount wrap_fee_per_mille hive_treasury hive_multisig_threshold chains',
    ],
    [settings.chains[0], 'key chain symbol contract multisig_threshold'],
    [wrap, 'msgHash data operators signatures timestamp expiration'],
  ]) {
    const missing = fields
      .split(' ')
      .filter((name: string) => !(name in answer))
    assert.deepEqual(missing, [])
  }
  // Nothing more, because everyone can read it
  assert.deepEqual(await get('/peers'), [
    { id: 'peer', address: '127.0.0.1:1', isPublic: false },
  ])
})

test('a proposal has the threshold of its chain and plain signatures', async () => {
  const pause = await addProposal('BASEHIVE', 'pause:null', ['op1'])
  await (addedChainServices.BASEHIVE as any).readState()
  // The contracts need as many for a higher one as it asks for
  await addProposal('BASEHIVE', 'update-threshold:3', ['op1'])
  await addProposal('HIVE', 'add-signer:alice', ['op1', 'alice'])
  // Nobody who can vote
  await addProposal('BASEHIVE', 'unpause:null', ['alice'])
  const signature = baseKeyOf('op1').sign(pause.msgHash).serialized
  await pause.addSignature('op1', signature)
  const { governance } = await import('@/governance/Governance')
  await (governance as any).process(pause)
  assert.deepEqual(
    (await get('/proposals')).map((p: any) => [
      p.chain,
      p.votes_required,
      p.votes_collected,
      p.voters,
      p.args,
      p.signatures,
      p.status,
    ]),
    [
      // One operator is enough for a pause
      [
        'BASEHIVE',
        1,
        1,
        ['op1'],
        [],
        { op1: signature },
        'ready, anyone can send it to the contract',
      ],
      ['BASEHIVE', 3, 1, ['op1'], [3], {}, 'has 0 of 3 signatures'],
      // The treasury of this test needs only one
      ['HIVE', 1, 1, ['op1'], [], {}, 'has 0 of 1 signatures'],
    ]
  )
})

test('a burn has everything to pay it by hand, and why it is not paid', async () => {
  // In the list by age, not in the order in which we read them
  await addPayout('nobody', 3)
  const burn = await addPayout('alice', 2)
  const id = burnId(2)
  ;(burn as any).time -= 1000
  const read = () => get('/pending-hive-unwraps?sort=asc&limit=1')
  const [answer, ...others] = await read()
  assert.deepEqual(others, [])
  assert.deepEqual(answer, {
    id,
    messenger: '0x' + '11'.repeat(20),
    txId: burn.payout!.txId,
    to: 'alice',
    amount: '1.000 HIVE',
    memo: `BASE:${id}`,
    burn_time: burn.time,
    status: 'has 0 of 1 signatures',
    operators: [],
    signatures: 0,
    required_signatures: 1,
    ready_to_broadcast: false,
  })
  const [unpayable] = await get('/pending-hive-unwraps')
  assert.deepEqual(
    [unpayable.id, unpayable.status],
    [burnId(3), 'no such Hive account, pay by hand']
  )
  const signature = keyOf('op1').sign(burn.payout!.digest).customToString()
  burn.payout!.addSignature('op1', signature)
  assert.equal((await read())[0].ready_to_broadcast, true)
  // Hive doesn't accept it anymore
  travel(24 * HOUR)
  assert.equal((await read())[0].ready_to_broadcast, false)
  // The second attempt has another id, but a payment with another memo is paid twice
  travel(2 * HOUR)
  for (const node of (hiveService as any).nodes) node.knownUntil = Date.now()
  hiveService.knownUntil = Date.now()
  await (pendingUnwraps as any).process(burn)
  const [second] = await read()
  assert.deepEqual([second.id, second.memo], [`${id}/1`, `BASE:${id}`])
})
