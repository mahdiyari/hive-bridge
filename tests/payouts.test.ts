import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { inspect } from 'node:util'
import { ethers } from 'ethers'
import {
  badGateway,
  Burn,
  EthMock,
  HiveMock,
  keyOf,
  serve,
  speedUp,
  startMocks,
  travel,
  txHash,
  until,
  wait,
} from './mock'

const HOUR = 3_600_000
const startedAt = Date.now()
speedUp(50)
const hive = new HiveMock(['op1', 'op2'], 2, ['alice', 'bob'])
const eth = new EthMock()
await startMocks(hive, eth, 'op1')

const { config } = await import('@/core/config')
const { hive: HIVE, hbd: HBD } = config.eth.sepolia.contract

// As for an old deposit, which must not change the limit for burns
config.general.wrapCutoff = 30 * 24 * HOUR

const { operators } = await import('@/network/Operators')
const { hiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { pendingWraps } = await import('@/core/Wraps')
const { messageList } = await import('@/network/messageList')
const { logger } = await import('@/utils/logger')
const { addChainService } = await import('@/core/addChainService')
const { pendingUnwraps } = await import('@/core/Unwraps')
await until('operators', () => operators.size === 2)
addChainService(hiveService, addedChainServices.ETHHIVE)
addChainService(hiveService, addedChainServices.ETHHBD)
hiveService.start()

const burn = (n: number, username: string, more: Partial<Burn> = {}) =>
  eth.burns.push({
    block: eth.finalized + 1,
    tx: txHash(n),
    index: n,
    amount: 1000n,
    username,
    contract: HIVE,
    ...more,
  })

/** op2 signs everything pending on op1 */
let op2Online = true
setInterval(() => {
  if (!op2Online) return
  for (const unwrap of pendingUnwraps.getAllUnwraps().values()) {
    const signature = keyOf('op2').sign(unwrap.digest).customToString()
    unwrap.addSignature('op2', signature)
  }
}, 5000)
/** Payouts since the start of the current test */
let start = 0
const payouts = () => hive.payouts.slice(start)
/** Someone else pays a burn, and our node knows it */
const payByOthers = async (id: string) => {
  hive.transfer('bridge4', '1.000 HIVE', `ETH:${id}`, { to: 'alice' })
  await until('the other payout', () => hiveService.hasPayout(`ETH:${id}`))
}
const memos = () => payouts().map(([, , memo]) => memo)
const real = hive.handler
afterEach(() => {
  hive.handler = real
  op2Online = true
  // A paid burn stays pending until the next check, and the tests count the pending ones
  pendingUnwraps.getAllUnwraps().clear()
  start = hive.payouts.length
})

test('F11: every burn of a transaction is paid once', async () => {
  const tx = txHash('batch')
  burn(1, 'alice', { tx })
  burn(2, 'alice', { tx })
  burn(3, 'bob', { tx, amount: 2000n })
  burn(4, 'alice', { tx, contract: HBD })
  eth.finalized += 32
  await until('all payouts', () => payouts().length === 4)
  await wait(1000)
  assert.deepEqual(
    payouts().sort((a, b) => (a[2] < b[2] ? -1 : 1)),
    [
      ['alice', '1.000 HIVE', `ETH:${tx}:1`],
      ['alice', '1.000 HIVE', `ETH:${tx}:2`],
      ['bob', '2.000 HIVE', `ETH:${tx}:3`],
      ['alice', '1.000 HBD', `ETH:${tx}:4`],
    ]
  )
})

test('F15: a burn which is paid by any other transaction is not paid again', async () => {
  const shared = mock.method(messageList, 'HIVE_SIGNATURES')
  // Before we know the burn, and after we signed it
  await payByOthers(`${txHash(22)}:22`)
  op2Online = false
  burn(22, 'alice')
  burn(23, 'alice')
  eth.finalized += 1
  await until('the other burn', () => pendingUnwraps.getAllUnwraps().size === 1)
  await payByOthers(`${txHash(23)}:23`)
  await until(
    'nothing pending',
    () => pendingUnwraps.getAllUnwraps().size === 0
  )
  op2Online = true
  await wait(1000)
  assert.deepEqual(memos(), [22, 23].map((n) => `ETH:${txHash(n)}:${n}`))
  const signed = shared.mock.calls.map(({ arguments: [key] }) => key)
  shared.mock.restore()
  assert.deepEqual(signed, [`${txHash(23)}:23`])
})

test('a burn which someone pays while we build the payout is not signed', async () => {
  const id = txHash('built')
  const memo = `ETH:${id}`
  hive.handler = (method, params) => {
    if (method.endsWith('get_block_header')) {
      for (const node of (hiveService as any).nodes) node.payoutMemos.add(memo)
    }
    return real(method, params)
  }
  const time = Date.now() - 3 * HOUR
  const burn = { id, trx: id, memo, to: 'alice', time }
  await pendingUnwraps.addUnwrap({ ...burn, amount: '1.000 HIVE' })
  assert.equal(pendingUnwraps.getAllUnwraps().size, 0)
})

test('a burn is not signed while the nodes disagree about its payout', async () => {
  const id = txHash('undecided')
  const memo = `ETH:${id}`
  const { nodes } = hiveService as any
  const [first, second] = nodes
  // One shows it, one doesn't, and one is not read yet
  first.payoutMemos.add(memo)
  nodes[1] = { payoutMemos: new Set(), knownUntil: 0 }
  const time = Date.now() - 3 * HOUR
  const burn = { id, trx: id, memo, to: 'alice', time }
  const add = () => pendingUnwraps.addUnwrap({ ...burn, amount: '1.000 HIVE' })
  await assert.rejects(add(), (e) => {
    // One line in the log
    assert.match(inspect(e), /^\[Error: .*can't tell yet if .* is paid\]$/)
    return true
  })
  assert.equal(pendingUnwraps.getAllUnwraps().size, 0)
  nodes[1] = second
  await add()
  assert.equal(pendingUnwraps.getAllUnwraps().size, 1)
})

test('a new signer of the contract signs the wraps which are already pending', async () => {
  const user = '0x' + '11'.repeat(20)
  hive.transfer('alice', '16.001 HIVE', `ETH:${user}`)
  const wraps = pendingWraps.getAllPendingWraps()
  const wrap = await until('the wrap', () => [...wraps.values()][0])
  assert.equal(wrap.signatures.size, 0)
  const key = new ethers.SigningKey(keyOf('op1').key)
  // Known only after a poll
  eth.signers = [['op1', ethers.computeAddress(key)]]
  await until('our signature', () => wrap.signatures.size === 1)
  assert.equal(wrap.signatures.list[0], key.sign(wrap.msgHash).serialized)
})

test('a burn is not signed while the contract is paused', async () => {
  const logs = [
    mock.method(logger, 'info'),
    mock.method(logger, 'warning'),
  ]
  const lines = () =>
    logs
      .flatMap(({ mock }) => mock.calls.map((call) => inspect(call.arguments)))
      .filter((line) => line.includes(txHash(29)))
  eth.views.paused = true
  await until('the pause', () => addedChainServices.ETHHIVE.paused)
  burn(29, 'alice')
  eth.finalized += 1
  await until('the burn', () => lines().length > 0)
  // More than a minute for the node, enough for several retries
  await wait(1500)
  assert.equal(pendingUnwraps.getAllUnwraps().size + payouts().length, 0)
  // Thousands can wait, so each one is in the log only once
  assert.equal(lines().length, 1)
  eth.views.paused = false
  await until('the payout', () => payouts().length === 1)
  logs.forEach(({ mock }) => mock.restore())
})

test('F15: a burn from before the known history is not retried forever', async () => {
  const warning = mock.method(logger, 'warning')
  const detail = {
    blockTime: Date.now() / 1000 - 8.1 * 24 * 3600,
    trx: txHash(24),
    logIndex: 24,
    amount: 1000n,
    username: 'alice',
  }
  ;(addedChainServices.ETHHIVE as any).event.dispatchEvent(
    new CustomEvent('unwrap', { detail })
  )
  await wait(1500)
  const logs = warning.mock.calls.map(({ arguments: [message] }) => message)
  warning.mock.restore()
  assert.deepEqual(logs, [
    `Unwrap ${txHash(24)}:24 is too old to know if it was paid`,
  ])
})

test('F23: a payout is broadcasted until it is in a block', async () => {
  // One node accepts everything and never shares it
  const nodes = [...config.hive.nodes]
  const silent = await serve((method, params) =>
    method.endsWith('broadcast_transaction') ? {} : real(method, params)
  )
  config.hive.nodes = [silent, silent, nodes[0]]
  burn(30, 'alice')
  eth.finalized += 32
  await until('the payout', () => payouts().length === 1)
  config.hive.nodes = nodes
})

test('F13: no burn is skipped after a long outage', async () => {
  const handler = eth.handler
  eth.handler = () => {
    throw badGateway
  }
  burn(40, 'alice', { block: eth.finalized + 3 })
  burn(41, 'alice', { block: eth.finalized + 2000 })
  burn(42, 'alice', { block: eth.finalized + 2990 })
  await wait(1000)
  eth.finalized += 3000
  travel(3000 * 12_000)
  eth.handler = handler
  eth.ranges = []
  await until('all payouts', () => payouts().length === 3, 20_000)
  assert.ok(eth.ranges.every(([from, to]) => to - from < 1000))
})

test('F14: an expired payout is signed again but never paid twice', async () => {
  const count = (n: number) =>
    memos().filter((m) => m.includes(txHash(n))).length
  op2Online = false
  // 50 is paid at the last moment by others, 51 is not
  burn(50, 'alice')
  burn(51, 'bob')
  eth.finalized += 32
  await until('both pending', () => pendingUnwraps.getAllUnwraps().size === 2)
  const first = [...pendingUnwraps.getAllUnwraps().values()].map(
    (u) => u.trx.digest().txId
  )

  // The nodes have the latest blocks but not the latest history from now on
  hive.historyLagBlocks = 3000
  // The burn is one hour old. Expired, but Hive didn't pass the safe time (25 hours)
  travel(23.5 * HOUR)
  await wait(1000)
  op2Online = true
  await wait(1000)
  assert.equal(payouts().length, 0)
  assert.ok(
    [...pendingUnwraps.getAllUnwraps().values()].every((u) =>
      first.includes(u.trx.digest().txId)
    )
  )

  // The next attempt can start, but the nodes don't know the latest history yet
  travel(1 * HOUR)
  await wait(2000)
  assert.equal(payouts().length, 0, 'signed without knowing the history')

  // Now they do, and 50 was paid
  hive.transfer('bridge4', '1.000 HIVE', `ETH:${txHash(50)}:50`, {
    to: 'alice',
    agoMs: 80 * 60_000,
  })
  hive.historyLagBlocks = 0
  await until('the second attempt', () => count(51) === 1)
  await wait(1500)
  assert.equal(count(50), 1)
  assert.equal(count(51), 1)
  await until(
    'nothing pending',
    () => pendingUnwraps.getAllUnwraps().size === 0
  )
})

test('F12: an old burn is paid even if Hive was down for a day after the start', async () => {
  travel(30 * HOUR)
  const detail = {
    blockTime: Math.floor((startedAt - 7 * 24 * HOUR) / 1000),
    trx: txHash(60),
    logIndex: 60,
    amount: 1000n,
    username: 'alice',
  }
  ;(addedChainServices.ETHHIVE as any).event.dispatchEvent(
    new CustomEvent('unwrap', { detail })
  )
  await until('the payout', () => payouts().length === 1)
  assert.deepEqual(memos(), [`ETH:${txHash(60)}:60`])
})
