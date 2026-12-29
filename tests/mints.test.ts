import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { ethers } from 'ethers'
import { wrappedHive } from '@/blockchain/base/contract'
import { config } from '@/core/config'
import {
  addressOf,
  addWrap,
  baseKeyOf,
  BaseMock,
  HiveMock,
  serve,
  speedUp,
  startMocks,
  until,
  wait,
} from './mock'

speedUp(50)
const base = new BaseMock()
const allSigners = ['op1', 'op2', 'op3'].map((name): [string, string] => [
  name,
  addressOf(name),
])
base.signers = allSigners
await startMocks(new HiveMock(['op1', 'op2', 'op3'], 2), base, 'op1')
const gasKey = '0x' + '77'.repeat(32)
config.base.gasKey = gasKey
const GAS_ADDRESS = ethers.computeAddress(gasKey)
const { sepolia } = config.base

const { addedChainServices } = await import('@/blockchain')
const { hiveService } = await import('@/blockchain/hive/HiveService')
const { mints } = await import('@/core/Mints')
const { pendingWraps } = await import('@/core/Wraps')
const { logger } = await import('@/utils/logger')
const { BASEHIVE, BASEHBD } = addedChainServices
const warning = mock.method(logger, 'warning')
/** What the log says about mints */
const lines = () =>
  warning.mock.calls
    .map(({ arguments: [line] }) => String(line))
    .filter((line) => line.includes('is not minted yet'))
BASEHIVE.start()
BASEHBD.start()
mints.start()

let count = 0
type Wrap = Awaited<ReturnType<typeof addWrap>>
const sign = (wrap: Wrap, name = 'op2') =>
  wrap.addSignature(name, baseKeyOf(name).sign(wrap.msgHash).serialized)
/** A deposit with enough signatures */
const deposit = async (chain: 'BASEHIVE' | 'BASEHBD' = 'BASEHIVE') => {
  const wrap = await addWrap(`deposit ${count++}`, Date.now(), chain)
  await sign(wrap)
  await sign(wrap, 'op3')
  return wrap
}
const isMinted = ({ data }: Wrap) =>
  base.mints.filter(({ trxId }) => trxId === data.trxId).length === 1
/** The arguments of the transactions for a deposit */
const sentFor = ({ data }: Wrap) =>
  base.sent
    .map((trx) => ({
      trx,
      args: wrappedHive.decodeFunctionData('wrap', trx.data),
    }))
    .filter(({ args }) => args.trxId === data.trxId)

const real = base.handler
const { nodes } = sepolia
/** A failed test must not break the ones after it */
afterEach(async () => {
  Object.assign(base, { handler: real, isMining: true, balances: {} })
  sepolia.nodes = nodes
  base.mine()
  base.signers = allSigners
  base.views.paused = false
  base.views.multisigThreshold = 2
  pendingWraps.wraps.clear()
  await until(
    'the normal state',
    () =>
      !BASEHIVE.paused &&
      BASEHIVE.multisigThreshold === 2 &&
      BASEHIVE.signers!.length === 3
  )
  // The last mint can still be on its way
  await wait(300)
  warning.mock.resetCalls()
  ;(mints as any).warned.clear()
})

test('a deposit with enough signatures is minted once, and forgotten when that is final', async () => {
  const wraps = [await deposit(), await deposit('BASEHBD')]
  await until('both', () => wraps.every(isMinted))
  await wait(1000)
  for (const wrap of wraps) {
    const all = sentFor(wrap)
    assert.equal(all.length, 1)
    const [{ trx, args }] = all
    const { address, amount, trxId, opInTrx, deadline, contract } = wrap.data
    assert.deepEqual(
      [...args].slice(0, 5),
      [address, amount, trxId, opInTrx, deadline].map((value) =>
        typeof value === 'number' ? BigInt(value) : value
      )
    )
    // More signatures only cost gas
    assert.equal(args.signatures.length, 2)
    assert.equal(trx.to, contract)
    assert.equal(trx.from, GAS_ADDRESS)
    assert.equal(trx.chainId, 84532n)
    // 0.05 and 0.001 gwei, and 20% more gas than the estimate
    assert.deepEqual(
      [trx.maxFeePerGas, trx.maxPriorityFeePerGas, trx.gasLimit],
      [50_000_000n, 1_000_000n, 120_000n]
    )
  }
  // A reorganization could still undo it
  hiveService.knownUntil = Date.now() + 3_600_000
  await wait(1000)
  assert.equal(pendingWraps.wraps.size, 2)
  base.mints.forEach((mint) => (mint.isFinal = true))
  await until('the end', () => pendingWraps.wraps.size === 0, 20_000)
  hiveService.knownUntil = 0
})

test('nothing is sent without enough signatures of the present signers', async () => {
  const wrap = await addWrap('few signatures')
  await until('our signature', () => wrap.signatures.has('op1'))
  await wait(1000)
  assert.equal(wrap.mint, undefined)
  await sign(wrap, 'op3')
  await wait(5)
  // Before its time comes, op3 is removed
  Object.assign(wrap, { mint: { restsUntil: Infinity, delay: 0 } })
  base.signers = allSigners.slice(0, 2)
  await until('the removal', () => BASEHIVE.signers!.length === 2)
  wrap.mint!.restsUntil = 0
  await wait(1000)
  assert.deepEqual(wrap.signatures.operators, ['op1'])
  assert.equal(sentFor(wrap).length, 0)
  await sign(wrap)
  await until('the mint', () => isMinted(wrap))
})

test('nothing is sent during a pause, and it goes on after it', async () => {
  base.views.paused = true
  await until('the pause', () => BASEHIVE.paused)
  const wrap = await deposit()
  let asked = 0
  base.handler = (method, params) => {
    if (method === 'eth_estimateGas') asked++
    return real(method, params)
  }
  await wait(1500)
  assert.equal(sentFor(wrap).length + asked, 0)
  base.views.paused = false
  await until('the mint', () => isMinted(wrap))
})

test('nothing is sent if the contract has the mint or would refuse it', async () => {
  const minted = await deposit()
  base.mints.push({ trxId: minted.data.trxId, opInTrx: 1, isFinal: false })
  // The contract got a higher threshold, and we don't know it yet
  const { views } = base
  const wrap = await deposit()
  const tried: string[] = []
  base.handler = (method, params) => {
    if (method === 'eth_estimateGas') {
      views.multisigThreshold = 3
      const { data } = params[0]
      tried.push(wrappedHive.decodeFunctionData('wrap', data).trxId)
    }
    const answer = () => real(method, params)
    try {
      return answer()
    } finally {
      views.multisigThreshold = 2
    }
  }
  await until('the refusal', () => lines().length > 0)
  await until(
    'the other one',
    () => minted.mint!.restsUntil > 1e6 + performance.now()
  )
  // Its gas isn't even asked
  assert.ok(!tried.includes(minted.data.trxId))
  assert.match(
    lines()[0],
    /the gas of a mint\. .*the contract says NotEnoughSignatures/
  )
  assert.equal(sentFor(wrap).length + sentFor(minted).length, 0)
  base.handler = real
  await until('the mint', () => isMinted(wrap))
  assert.equal(sentFor(minted).length, 0)
})

test('one bad node can neither stop the mints nor spend more', async () => {
  const lie = (method: string, answer: any) => (name: string, params: any) => {
    if (name === method) return answer
    return real(name, params)
  }
  const hasMinted = wrappedHive.getFunction('hasMinted')!.selector
  const swallowed: string[] = []
  const bad = {
    'a high nonce': lie('eth_getTransactionCount', '0x99'),
    'a low nonce': lie('eth_getTransactionCount', '0x0'),
    'much gas': lie('eth_estimateGas', '0xffffff'),
    'little gas': lie('eth_estimateGas', '0x5208'),
    'minted already': (method: string, params: any) =>
      params[0]?.data?.startsWith(hasMinted)
        ? ethers.toBeHex(1, 32)
        : real(method, params),
    'accepting without sharing': (method: string, params: any) =>
      method === 'eth_sendRawTransaction'
        ? swallowed.push(params[0]) && '0x' + '00'.repeat(32)
        : real(method, params),
    silent: () => new Promise(() => {}),
  }
  for (const [name, handler] of Object.entries(bad)) {
    const node = await serve(handler)
    sepolia.nodes = nodes.with(0, node)
    Object.assign(BASEHIVE, { nodes: sepolia.nodes })
    const wrap = await deposit()
    await until(name, () => isMinted(wrap))
    assert.equal(sentFor(wrap).length, 1, name)
    assert.equal(sentFor(wrap)[0].trx.gasLimit, 120_000n, name)
  }
  assert.equal(swallowed.length, 1)
  assert.deepEqual(lines(), [])
  Object.assign(BASEHIVE, { nodes })
})

test('one transaction at a time, also with many deposits of both tokens', async () => {
  const wraps: Wrap[] = []
  for (let i = 0; i < 10; i++) {
    wraps.push(await deposit(i % 2 ? 'BASEHBD' : 'BASEHIVE'))
  }
  const before = base.sent.length
  let most = 0
  base.isMining = false
  const blocks = setInterval(() => {
    most = Math.max(most, base.pending.length)
    base.mine()
  }, 2_000)
  await until('all', () => wraps.every(isMinted), 30_000)
  clearInterval(blocks)
  assert.equal(most, 1)
  const nonces = base.sent.slice(before).map(({ nonce }) => nonce)
  assert.equal(nonces.length, wraps.length)
  assert.deepEqual(
    nonces,
    nonces.map((_, i) => nonces[0] + i)
  )
})

test('a transaction which stays pending is minted later and never twice, and nothing waits for it', async () => {
  base.isMining = false
  const wrap = await deposit()
  await until('the transaction', () => sentFor(wrap).length === 1)
  const other = await deposit()
  // We still sign during that
  await until('our signature', () => other.signatures.has('op1'))
  await until('several tries', () => wrap.mint!.delay >= 40_000, 20_000)
  // The others are refused, because they have the same nonce
  assert.equal(base.pending.length, 1)
  // One line for each reason, however often we try
  const reasons = lines().map((line) => line.replace(/.*\(will retry\): /, ''))
  assert.ok(reasons.some((reason) => /is not in a block yet/.test(reason)))
  assert.ok(reasons.length <= 2, reasons.join('\n'))
  base.isMining = true
  base.mine()
  await until('both', () => isMinted(wrap) && isMinted(other), 30_000)
  await wait(1000)
  assert.ok(isMinted(wrap) && isMinted(other))
  assert.equal(sentFor(wrap).length, 1)
})

test('a transaction from before a crash does not stop the node after it', async () => {
  const wrap = await addWrap('crash')
  const wallet = new ethers.Wallet(gasKey)
  // From the node before the restart, about another deposit
  const nonce = base.nonces[GAS_ADDRESS] ?? 0
  const fees = { maxFeePerGas: 50_000_000, maxPriorityFeePerGas: 1_000_000 }
  const old = await wallet.signTransaction({
    ...{ type: 2, chainId: 84532, nonce, to: wrap.data.contract },
    ...{ data: '0x', gasLimit: 100_000, ...fees },
  })
  base.isMining = false
  await base.handler('eth_sendRawTransaction', [old])
  await sign(wrap)
  await until('the refusal', () => lines().length > 0)
  assert.match(lines()[0], /no node accepts .*underpriced/)
  base.isMining = true
  base.pending.length = 0
  base.nonces[GAS_ADDRESS] = nonce + 1
  await until('the mint', () => isMinted(wrap))
  base.sent = base.sent.filter(({ data }) => data !== '0x')
})

test('a key without ETH is told once, and the mints go on when it has some', async () => {
  // First a harmless refusal, which must not hide the other one
  base.handler = (method, params) => {
    if (method === 'eth_sendRawTransaction') throw new Error('nonce too low')
    return real(method, params)
  }
  const wraps = [await deposit(), await deposit()]
  await until('the first line', () => lines().length === 1)
  assert.match(lines()[0], /nonce too low/)
  warning.mock.resetCalls()
  base.balances[GAS_ADDRESS] = 5n
  base.handler = real
  await until('several tries', () =>
    wraps.every(({ mint }) => mint && mint.delay >= 40_000)
  )
  assert.equal(lines().length, 1)
  assert.match(
    lines()[0],
    new RegExp(`accepts the transaction of ${GAS_ADDRESS}: insufficient fun`)
  )
  assert.ok(!lines()[0].includes('77'.repeat(10)))
  base.balances = {}
  await until('both', () => wraps.every(isMinted), 30_000)
})

test('a mint which disappears again is sent again', async () => {
  const wrap = await deposit()
  await until('the mint', () => isMinted(wrap))
  await until('the rest', () => wrap.mint!.restsUntil > performance.now() + 1e6)
  // The block was replaced by another one
  base.mints.pop()
  wrap.mint!.restsUntil = 0
  await until('the second mint', () => isMinted(wrap))
})

test('every node has another order, and nobody waits longer than 30 seconds', async (t) => {
  t.mock.method(mints as any, 'process', async (wrap: Wrap) => {
    order.push(wrap)
    wrap.mint!.restsUntil = Infinity
    return true
  })
  const order: Wrap[] = []
  const start = performance.now()
  const wraps: Wrap[] = []
  for (let i = 0; i < 20; i++) wraps.push(await deposit())
  await until('the times', () => wraps.every(({ mint }) => mint))
  const now = performance.now()
  const times = new Map(wraps.map((wrap) => [wrap, wrap.mint!.restsUntil]))
  await until('all', () => order.length === 20)
  const known = [...times.values()].filter((time) => time !== Infinity)
  assert.ok(known.every((time) => time >= start && time <= now + 30_000))
  assert.ok(Math.max(...known) - Math.min(...known) > 5_000)
  // By their times and not by their age
  assert.notDeepEqual(order, wraps)
  assert.notDeepEqual(order, wraps.toReversed())
})
