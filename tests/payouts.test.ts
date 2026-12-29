import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { inspect } from 'node:util'
import { PrivateKey } from 'hive-tx'
import type { Payout } from '@/core/Unwrap'
import {
  addPayout,
  addressOf,
  badGateway,
  Burn,
  baseKeyOf,
  BaseMock,
  burnId,
  HiveMock,
  keyOf,
  noCredits,
  serve,
  speedUp,
  startMocks,
  travel,
  until,
  wait,
} from './mock'

const HOUR = 3_600_000
const startedAt = Date.now()
speedUp(50)
const hive = new HiveMock(['op1', 'op2'], 2, ['alice', 'bob'])
const base = new BaseMock()
await startMocks(hive, base, 'op1')

const { config } = await import('@/core/config')
const { hive: HIVE, hbd: HBD } = config.base.sepolia.contract

const { operators, startOperators } = await import('@/network/Operators')
const { hiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { pendingWraps } = await import('@/core/Wraps')
const { messageList } = await import('@/network/messageList')
const { logger } = await import('@/utils/logger')
const { addChainService } = await import('@/core/addChainService')
const { pendingUnwraps } = await import('@/core/Unwraps')
const { getAttempt } = await import('@/core/Unwrap')
await startOperators()
addChainService(hiveService, addedChainServices.BASEHIVE)
addChainService(hiveService, addedChainServices.BASEHBD)
hiveService.start()

/** Returns the id which it gets in the contract */
const burn = (username: string, more: Partial<Burn> = {}) => {
  const { contract = HIVE } = more
  const before = base.burns.filter((burn) => burn.contract === contract)
  base.burns.push({ amount: 1000n, username, contract, ...more })
  return `${contract}:${before.length}`
}

const pending = () => [...pendingUnwraps.burns.values()]
const signatureOf = (operator: string, { digest }: Payout) =>
  keyOf(operator).sign(digest).customToString()
/** op2 signs everything pending on op1 */
let op2Online = true
setInterval(() => {
  if (!op2Online) return
  for (const { payout } of pending()) {
    payout?.addSignature('op2', signatureOf('op2', payout))
  }
}, 5000)
/** Payouts since the start of the current test */
let start = 0
const payouts = () => hive.payouts.slice(start)
/** Someone else pays a burn, and our node knows it */
const payByOthers = async (id: string) => {
  hive.transfer('bridge4', '1.000 HIVE', `BASE:${id}`, { to: 'alice' })
  await until('the other payout', () => hiveService.hasPayout(`BASE:${id}`))
}
const memos = () => payouts().map(([, , memo]) => memo)
/** One step for a burn, which must not be in the loop at the same time */
const step = (burn: object) => (pendingUnwraps as any).process(burn)
const real = hive.handler
const realBase = base.handler
const accounts = { ...hive.accounts }
const rpcNodes = config.hive.nodes
const { nodes } = hiveService as any
const realNodes = [...nodes]
const getKeys = () => [...operators.values()].map((o) => o.publicKey).join()
const realKeys = getKeys()
/** A failed test must not break the ones after it */
afterEach(async () => {
  // Not restoreAll(), which would also undo a later travel()
  mock.reset()
  Object.assign(hive, { handler: real, historyLagBlocks: 0, headOffsetMs: 0 })
  Object.assign(hive.accounts, accounts)
  Object.assign(base, { handler: realBase })
  base.views.paused = false
  config.hive.nodes = rpcNodes
  nodes.splice(0, 3, ...realNodes)
  op2Online = true
  pendingWraps.wraps.clear()
  const { BASEHIVE, BASEHBD } = addedChainServices
  const isRead = ({ contractAddress, nextBurn }: any) =>
    base.burns.filter(({ contract }) => contract === contractAddress).length ===
    nextBurn
  await until(
    'the normal state',
    () =>
      !BASEHIVE.paused &&
      !BASEHBD.paused &&
      isRead(BASEHIVE) &&
      isRead(BASEHBD) &&
      getKeys() === realKeys
  )
  // A paid burn stays pending until the next check, and the tests count the pending ones
  pendingUnwraps.burns.clear()
  // A broadcast can still be on its way
  await wait(100)
  start = hive.payouts.length
})

test('equal burns are paid once each, and the two contracts have their own numbers', async () => {
  burn('alice')
  burn('alice')
  burn('bob', { amount: 2000n })
  burn('alice', { contract: HBD })
  await until('all payouts', () => payouts().length === 4)
  await wait(1000)
  assert.deepEqual(
    payouts().sort((a, b) => (a[2] < b[2] ? -1 : 1)),
    [
      ['alice', '1.000 HBD', `BASE:${HBD}:0`],
      ['alice', '1.000 HIVE', `BASE:${HIVE}:0`],
      ['alice', '1.000 HIVE', `BASE:${HIVE}:1`],
      ['bob', '2.000 HIVE', `BASE:${HIVE}:2`],
    ]
  )
})

test('a burn which is paid by any other transaction is not paid again', async () => {
  const shared = mock.method(messageList, 'HIVE_SIGNATURES')
  // Before we know the burn, and after we signed it
  const next = base.burns.filter(({ contract }) => contract === HIVE).length
  await payByOthers(`${HIVE}:${next}`)
  op2Online = false
  const ids = [burn('alice'), burn('alice')]
  await until('our signature', () => shared.mock.callCount() === 1)
  await payByOthers(ids[1])
  await until('nothing pending', () => pending().length === 0)
  op2Online = true
  await wait(1000)
  assert.deepEqual(
    memos(),
    ids.map((id) => `BASE:${id}`)
  )
  const signed = shared.mock.calls.map(({ arguments: [key] }) => key)
  assert.deepEqual(signed, [ids[1]])
})

test('a burn which someone pays while we build the payout is not signed', async () => {
  op2Online = false
  const id = burnId(5000)
  hive.handler = (method, params) => {
    if (method.endsWith('get_accounts')) {
      for (const node of nodes) node.payoutMemos.add(`BASE:${id}`)
    }
    return real(method, params)
  }
  const { payout } = await addPayout('alice', 5000)
  assert.deepEqual(payout!.signatures.operators, [])
})

test('the history is checked directly before every signature', async () => {
  op2Online = false
  let check = ''
  const isPaid = hiveService.isPaid.bind(hiveService)
  mock.method(hiveService, 'isPaid', (memo: string, until: number) => {
    check = `${memo} ${until}`
    // This runs at the first await after the check, and then the check can be outdated
    queueMicrotask(() => (check = ''))
    return isPaid(memo, until)
  })
  const { sign } = PrivateKey.prototype
  const checks: string[] = []
  mock.method(
    PrivateKey.prototype,
    'sign',
    function (this: PrivateKey, digest: Uint8Array) {
      checks.push(check)
      return sign.call(this, digest)
    }
  )
  const burn = await addPayout('alice')
  pendingUnwraps.burns.clear()
  const starts = [getAttempt(burn).start]
  ;(burn as any).time -= 25 * HOUR
  starts.push(getAttempt(burn).start)
  await step(burn)
  assert.deepEqual(
    checks,
    starts.map((start) => `${burn.memo} ${start}`)
  )
})

test('a burn is not signed while the nodes disagree about its payout', async () => {
  op2Online = false
  const id = burnId(5001)
  const memo = `BASE:${id}`
  const [first, second] = nodes
  const warning = mock.method(logger, 'warning')
  // One shows it, one doesn't, and one is not read yet
  first.payoutMemos.add(memo)
  nodes[1] = { payoutMemos: new Set(), set knownUntil(_: number) {} }
  const burn = await addPayout('alice', 5001)
  pendingUnwraps.burns.clear()
  assert.deepEqual(burn.payout!.signatures.operators, [])
  assert.match(burn.status, /can't tell yet if BASE:.* is paid/)
  await step(burn)
  const lines = warning.mock.calls.filter((c) => inspect(c).includes(id))
  assert.equal(lines.length, 1)
  nodes[1] = second
  first.payoutMemos.delete(memo)
  await step(burn)
  assert.deepEqual(burn.payout!.signatures.operators, ['op1'])
})

test('nothing is asked or logged about each burn while the history is unknown', async () => {
  const warning = mock.method(logger, 'warning')
  const burn = await addPayout('alice')
  burn.payout = undefined
  let calls = 0
  hive.handler = (method, params) => {
    if (method.endsWith('get_accounts') && params[0].includes('alice')) calls++
    return real(method, params)
  }
  hiveService.knownUntil = Date.now() - 6 * 60_000
  const lines = warning.mock.callCount()
  await step(burn)
  assert.equal(burn.status, 'waits until the Hive nodes show the last minutes')
  assert.deepEqual([calls, warning.mock.callCount()], [0, lines])
})

test('a wrong clock does not make us believe an old history', async () => {
  // The first attempt was paid at the last moment. One node hides it, one is an hour late
  op2Online = false
  const { now } = Date
  const clock = mock.method(Date, 'now')
  const node = (knownUntil: number, memos: string[] = []) => ({
    payoutMemos: new Set(memos),
    knownUntil,
  })
  const burn = await addPayout('alice')
  ;(burn as any).time = now() - 25.1 * HOUR
  nodes.splice(0, 3, node(now()), node(now(), [burn.memo]), node(now() - HOUR))
  hive.handler = (method, params) => {
    if (method.endsWith('get_block_header')) {
      clock.mock.mockImplementation(() => now() - 3 * HOUR)
      hive.headOffsetMs = 3 * HOUR
    }
    return real(method, params)
  }
  await step(burn)
  assert.equal(burn.payout!.key, `${burn.id}/1`)
  assert.match(burn.status, /can't tell yet/)
  assert.deepEqual(burn.payout!.signatures.operators, [])
})

test('an attempt starts an hour after the previous one expired', async () => {
  const burn = await addPayout('alice')
  const { key, start } = getAttempt(burn)
  const { expiration } = burn.payout!.trx.transaction!
  const end = Date.parse(expiration + 'Z')
  const clock = mock.method(Date, 'now', () => end + 0.9 * HOUR)
  assert.equal(getAttempt(burn).key, key)
  assert.ok(burn.payout!.isExpired())
  clock.mock.mockImplementation(() => end + 1.1 * HOUR)
  const next = getAttempt(burn)
  assert.equal(next.key, `${key}/1`)
  assert.ok(next.start > end + HOUR && start < end)
})

test('a new signer of the contract signs the wraps which are already pending', async () => {
  const user = '0x' + '11'.repeat(20)
  hive.transfer('alice', '16.001 HIVE', `BASE:${user}`)
  const { wraps } = pendingWraps
  const wrap = await until('the wrap', () => [...wraps.values()][0])
  assert.equal(wrap.signatures.size, 0)
  // Known only after a poll
  base.signers = [['op1', addressOf('op1')]]
  await until('our signature', () => wrap.signatures.size === 1)
  const { serialized } = baseKeyOf('op1').sign(wrap.msgHash)
  assert.equal(wrap.signatures.list[0], serialized)
})

test('a new operator signs the payouts which are already pending', async () => {
  const shared = mock.method(messageList, 'HIVE_SIGNATURES')
  op2Online = false
  // Not our key anymore
  const { op1 } = hive.accounts
  hive.accounts.op1 = { ...op1, active: hive.accounts.alice.active }
  const { publicKey } = operators.get('op1')!
  await until('the change', () => operators.get('op1')!.publicKey !== publicKey)
  burn('alice')
  const payout: Payout = await until('the burn', () => pending()[0]?.payout)
  await wait(500)
  assert.deepEqual([payout.signatures.size, shared.mock.callCount()], [0, 0])
  // The signature of a peer comes first, and we don't send it to the others again
  const signature = signatureOf('op2', payout)
  assert.equal(payout.addSignature('op2', signature), 'added')
  hive.accounts.op1 = op1
  await until('the payout', () => payouts().length === 1)
  const sent = shared.mock.calls.map(({ arguments: [, s] }) => s.operators)
  assert.deepEqual(sent, [['op1']])
})

test('only the signatures of current operators count, and Hive gets nothing before there are enough', async () => {
  op2Online = false
  const burn = await addPayout('alice')
  pendingUnwraps.burns.clear()
  const payout = burn.payout!
  const { op2 } = hive.accounts
  const { publicKey } = operators.get('op2')!
  payout.addSignature('op2', signatureOf('op2', payout))
  hive.accounts.op2 = { ...op2, active: hive.accounts.bob.active }
  await until('the change', () => operators.get('op2')!.publicKey !== publicKey)
  const { length } = hive.broadcasts
  await step(burn)
  assert.deepEqual(payout.signatures.operators, ['op1'])
  assert.equal(burn.status, 'has 1 of 2 signatures')
  assert.equal(hive.broadcasts.length, length)
})

test('a burn is not signed while the contract is paused', async () => {
  const shared = mock.method(messageList, 'HIVE_SIGNATURES')
  op2Online = false
  // Signed before the pause, so it goes on
  const first = burn('alice')
  await until('our signature', () => shared.mock.callCount() === 1)
  base.views.paused = true
  await until('the pause', () => addedChainServices.BASEHIVE.paused)
  burn('alice')
  op2Online = true
  await until('the second burn', () => pending().at(-1)?.payout)
  await until('the first payout', () => payouts().length === 1)
  // More than a minute for the node, enough for several rounds
  await wait(1500)
  assert.deepEqual(memos(), [`BASE:${first}`])
  const { payout, status } = pending().at(-1)!
  assert.deepEqual(payout!.signatures.operators, ['op2'])
  assert.equal(status, 'waits until the contract is not paused')
  base.views.paused = false
  await until('the payout', () => payouts().length === 2)
})

test('a burn which can be paid already in an unknown way is not paid', async () => {
  const tooOld = 'too old, check if it was paid in another way and pay by hand'
  const warning = mock.method(logger, 'warning')
  const add = (index: number, days: number) =>
    (addedChainServices.BASEHIVE as any).listeners[0]({
      blockTime: Date.now() / 1000 - days * 24 * 3600,
      index,
      messenger: '0x',
      amount: 1000n,
      username: 'alice',
    })
  add(6000, 8.1)
  await wait(1500)
  assert.equal(pending()[0].status, tooOld)
  const logs = warning.mock.calls.map(({ arguments: [message] }) => message)
  assert.deepEqual(logs, [`Unwrap ${burnId(6000)} is not paid yet: ${tooOld}`])
  // A payment by hand with the right memo ends it
  await payByOthers(burnId(6000))
  await until('nothing pending', () => pending().length === 0)
})

test('there is a pause after every message, because peers drop more than 100 per second', async () => {
  op2Online = false
  const events: string[] = []
  mock.method(messageList, 'HIVE_SIGNATURES', () => events.push('ours'))
  mock.method(messageList, 'REQUEST_HIVE_SIGNATURES', () =>
    events.push('request')
  )
  const timeout = globalThis.setTimeout
  mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
    if (ms === 50) events.push('pause')
    return timeout(fn, ms)
  })
  await addPayout('alice')
  assert.deepEqual(events, ['ours', 'pause', 'request', 'pause'])
})

test('a payout goes on if the missing signatures come directly after the request', async () => {
  op2Online = false
  mock.method(messageList, 'REQUEST_HIVE_SIGNATURES', (key: string) => {
    const payout = pendingUnwraps.getPayout(key)!
    payout.addSignature('op2', signatureOf('op2', payout))
  })
  const burn = await addPayout('alice')
  assert.equal(burn.status, 'sent to Hive, waits until it is irreversible')
  assert.equal(payouts().length, 1)
})

test('a burn rests longer after every step, until the next attempt', async () => {
  op2Online = false
  const burn = await addPayout('alice')
  pendingUnwraps.burns.clear()
  const rests = [burn.delay / 1000]
  const rest = async () => {
    await step(burn)
    assert.ok(burn.restsUntil > performance.now() + burn.delay / 2)
    rests.push(burn.delay / 1000)
  }
  for (let i = 0; i < 7; i++) await rest()
  ;(burn as any).time -= 25 * HOUR
  await rest()
  assert.deepEqual(rests, [10, 20, 40, 80, 160, 320, 600, 600, 10])
})

test('a burn is paid in time when the clock goes back', async () => {
  op2Online = false
  burn('alice')
  await until('our signature', () => pending()[0]?.payout?.signatures.size)
  const { now } = Date
  mock.method(Date, 'now', () => now() - HOUR / 2)
  op2Online = true
  await until('the payout', () => payouts().length === 1)
})

test('the same burn twice changes nothing, and signatures count only for their attempt', async () => {
  op2Online = false
  const burn = await addPayout('alice', 5002)
  const { key } = burn.payout!
  await addPayout('alice', 5002)
  assert.equal(pendingUnwraps.getPayout(key), burn.payout)
  // Otherwise honest peers with another clock are penalized for an invalid signature
  assert.equal(pendingUnwraps.getPayout(`${key}/1`), undefined)
})

test('a burn without an account stays in the list and is not paid later', async () => {
  // Someone else could register the account to get the money
  burn('typo')
  // The Hive nodes give an error for a name which is too long
  burn('x'.repeat(17))
  await until(
    'both',
    () => pending().filter(({ byHand }) => byHand).length === 2
  )
  hive.addAccount('typo')
  await wait(1500)
  assert.deepEqual(payouts(), [])
  assert.deepEqual(
    pending().map(({ status }) => status),
    Array(2).fill('no such Hive account, pay by hand')
  )
})

test('the biggest burn is first, also when it is the last one', async () => {
  op2Online = false
  const signed: string[] = []
  mock.method(messageList, 'HIVE_SIGNATURES', (key: string) => signed.push(key))
  hive.handler = async (method, params) => {
    if (method.endsWith('get_accounts')) await wait(20)
    return real(method, params)
  }
  // They need several seconds
  for (let n = 0; n < 300; n++) burn('alice', { amount: 1n })
  await until('the first ones', () => signed.length > 5)
  const id = burn('alice', { amount: 2n })
  await until('the big one', () => signed.includes(id))
  assert.ok(signed.length < 150, `after ${signed.length} others`)
})

test('the biggest burn gets the first resource credits of the treasury', async () => {
  const warning = mock.method(logger, 'warning')
  let credits = 0
  const tried: string[] = []
  hive.handler = (method, params) => {
    if (method.endsWith('broadcast_transaction')) {
      const { amount } = params[0].operations[0][1]
      tried.push(amount)
      if (credits-- < 1) {
        throw new Error(noCredits(tried.length))
      }
    }
    return real(method, params)
  }
  burn('alice', { amount: 1n })
  const first = burn('alice', { amount: 5000n })
  burn('alice', { amount: 2n })
  await until('many rounds', () => tried.length > 60)
  // The first round can have only a part of them
  assert.deepEqual(new Set(tried.slice(-30)), new Set(['5.000 HIVE']))
  const big = pending().find(({ amount }) => amount === '5.000 HIVE')!
  assert.match(big.status, /^Account: bridge4 has \d+ RC, needs/)
  const lines = warning.mock.calls.filter((c) => inspect(c).includes(big.id))
  assert.equal(lines.length, 1)
  credits = 1
  await until('the first payout', () => payouts().length === 1)
  assert.deepEqual(memos(), [`BASE:${first}`])
  credits = Infinity
  await until('the others', () => payouts().length === 3)
})

test('a burn behind one without resource credits says that it waits for its turn', async () => {
  op2Online = false
  hive.handler = (method, params) => {
    if (method.endsWith('broadcast_transaction')) throw new Error(noCredits(1))
    return real(method, params)
  }
  const small = await addPayout('alice')
  const big = await addPayout('alice')
  assert.equal(small.status, 'has 1 of 2 signatures')
  Object.assign(big, { value: 2 })
  big.payout!.addSignature('op2', signatureOf('op2', big.payout!))
  small.restsUntil = big.restsUntil = 0
  await until('the big one', () => big.status.includes(' RC, needs '))
  await until('the small one', () =>
    small.status.startsWith('waits for its turn')
  )
})

test('a payout which Hive refuses does not hold back the smaller ones', async () => {
  const warning = mock.method(logger, 'warning')
  let tries = 0
  hive.handler = (method, params) => {
    if (
      method.endsWith('broadcast_transaction') &&
      params[0].operations[0][1].amount === '5.000 HIVE'
    ) {
      throw new Error(`Not enough funds, try ${tries++}`)
    }
    return real(method, params)
  }
  const refused = burn('alice', { amount: 5000n })
  const smaller = burn('alice')
  await until('three rounds', () => tries >= 9)
  await until('the smaller one', () => payouts().length === 1)
  assert.deepEqual(memos(), [`BASE:${smaller}`])
  // Why it is not paid is in the list, but only once in the log
  assert.match(pending()[0].status, /^Not enough funds, try \d/)
  const lines = warning.mock.calls.filter((c) => inspect(c).includes(refused))
  assert.equal(lines.length, 1)
  hive.handler = real
  await until('the payout', () => payouts().length === 2, 20_000)
})

test('the answers of the Hive nodes can not fill the log or the API', async () => {
  const burn = await addPayout('alice')
  pendingUnwraps.burns.clear()
  burn.payout!.addSignature('op2', signatureOf('op2', burn.payout!))
  let n = 0
  hive.handler = (method, params) => {
    if (!method.endsWith('broadcast_transaction')) return real(method, params)
    throw new Error(`${n++}`.repeat(10_000))
  }
  await step(burn)
  assert.equal(burn.status.length, 500)
})

test('the public status does not tell which Hive nodes we use, but the log does', async () => {
  op2Online = false
  const warning = mock.method(logger, 'warning')
  const burn = await addPayout('alice')
  pendingUnwraps.burns.clear()
  burn.payout!.addSignature('op2', signatureOf('op2', burn.payout!))
  const statusWith = async (...nodes: string[]) => {
    config.hive.nodes = nodes
    await step(burn)
    return burn.status
  }
  const refused = 'http://127.0.0.1:1'
  const named = 'http://localhost:1'
  // The broadcast
  assert.match(await statusWith(refused, refused, refused), /^ECONNREFUSED$/)
  assert.match(await statusWith(named, named, named), /^E[A-Z_]+$/)
  // The search of the block, which must be one that we don't know yet
  burn.payout = undefined
  ;(burn as any).time -= 7 * HOUR
  hive.handler = (method, params) => {
    if (method.endsWith('get_block_header')) throw new Error('out of order')
    return real(method, params)
  }
  assert.match(
    await statusWith(...rpcNodes),
    /^Can't find the last Hive block until [^ ]+$/
  )
  // The majority, here about the account
  assert.match(
    await statusWith(refused, named),
    /^More than half of the nodes must give the same answer to [^ ]+$/
  )
  const lines = warning.mock.calls.map(({ arguments: [line] }) => line)
  assert.match(lines.at(-2), /127\.0\.0\.1:\d+: /)
  assert.match(lines.at(-1), /localhost:1: /)
})

test('a payout is broadcasted until it is in a block', async () => {
  // One node accepts everything and never shares it
  const silent = await serve((method, params) =>
    method.endsWith('broadcast_transaction') ? {} : real(method, params)
  )
  config.hive.nodes = [silent, silent, rpcNodes[0]]
  burn('alice')
  await until('the payout', () => payouts().length === 1)
})

test('no burn is skipped after a long outage', async () => {
  base.handler = () => {
    throw badGateway
  }
  for (let i = 0; i < 3; i++) burn('alice')
  await wait(1000)
  travel(10 * HOUR)
  base.handler = realBase
  await until('all payouts', () => payouts().length === 3, 20_000)
})

test('an expired payout is signed again but never paid twice', async () => {
  const count = (id: string) =>
    memos().filter((memo) => memo === `BASE:${id}`).length
  op2Online = false
  // One is paid at the last moment by others, the other one is not
  const time = Math.floor(Date.now() / 1000) - 3600
  const paid = burn('alice', { time })
  const unpaid = burn('bob', { time })
  const txIds = () => pending().map(({ payout }) => payout?.txId)
  await until('both', () => txIds().filter(Boolean).length === 2)
  const first = txIds()

  // The nodes have the latest blocks but not the latest history from now on
  hive.historyLagBlocks = 3000
  // The burn is one hour old. Expired, but Hive didn't pass the safe time (25 hours)
  travel(23.5 * HOUR)
  await wait(1000)
  op2Online = true
  await wait(1000)
  assert.equal(payouts().length, 0)
  assert.deepEqual(txIds(), first)
  assert.deepEqual(
    new Set(pending().map(({ status }) => status)),
    new Set(['expired, the next attempt starts an hour later'])
  )

  // The next attempt can start, but the nodes don't know the latest history yet
  travel(1 * HOUR)
  await wait(2000)
  assert.equal(payouts().length, 0, 'signed without knowing the history')

  // Now they do, and one was paid
  hive.transfer('bridge4', '1.000 HIVE', `BASE:${paid}`, {
    to: 'alice',
    agoMs: 80 * 60_000,
  })
  hive.historyLagBlocks = 0
  await until('the second attempt', () => count(unpaid) === 1, 20_000)
  await wait(1500)
  assert.equal(count(paid), 1)
  assert.equal(count(unpaid), 1)
  await until('nothing pending', () => pending().length === 0)
})

test('an old burn is paid even if Hive was down for a day after the start', async () => {
  travel(30 * HOUR)
  ;(addedChainServices.BASEHIVE as any).listeners[0]({
    blockTime: Math.floor((startedAt - 7 * 24 * HOUR) / 1000),
    index: 6001,
    messenger: '0x',
    amount: 1000n,
    username: 'alice',
  })
  await until('the payout', () => payouts().length === 1)
  assert.deepEqual(memos(), [`BASE:${burnId(6001)}`])
})
