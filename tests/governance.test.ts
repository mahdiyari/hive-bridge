import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { ethers } from 'ethers'
import { config } from '@/core/config'
import {
  badGateway,
  EthMock,
  HiveMock,
  keyOf,
  serve,
  speedUp,
  startMocks,
  travel,
  until,
  wait,
  watchRejections,
} from './mock'

const MINUTE = 60_000
const crashes = watchRejections()
speedUp(50)
const names = ['op1', 'op2', 'op3']
const hive = new HiveMock(names, 2, ['newop', 'eve', 'third'])
const eth = new EthMock()
const addressOf = (name: string) =>
  ethers.computeAddress(new ethers.SigningKey(keyOf(name).key))
eth.signers = names.map((name) => [name, addressOf(name)])
await startMocks(hive, eth, 'op1')

const { operators } = await import('@/network/Operators')
const { HiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { Governance, proposals } = await import('@/governance/Governance')
const { logger } = await import('@/utils/logger')
await until('operators', () => operators.size === 3)

let hiveService = new HiveService()
/** The same as restarting the node, which reads the memos of the last day again */
const restart = () => {
  // Stop the old node, two of them replace the proposals of each other and lose votes
  Object.assign(hiveService, { poll: () => {} })
  proposals.clear()
  hiveService = new HiveService()
  new Governance(hiveService)
  hiveService.start()
}
restart()

const treasury = () => hive.accounts.bridge4.active
const signers = () =>
  treasury()
    .account_auths.map((a: any) => a[0])
    .sort()
/** A proposal can't be executed in the block which starts it, so send it some seconds ago */
const send = (from: string, memo: string, agoMs = 15_000) =>
  hive.transfer(from, '0.001 HIVE', `governance:${memo}`, { agoMs })
const get = (key: string) => proposals.get(key as any)
const signedByUs = (key: string) => get(key)?.signatures.has('op1')
/** Another operator votes over P2P */
const vote = async (key: string, operator: string) => {
  const digest = get(key)!.trx!.digest().digest
  await get(key)!.vote(operator, keyOf(operator).sign(digest).customToString())
}
/** Start by us and approve by the others */
const execute = async (change: string, others = ['op2']) => {
  const before = hive.accounts.bridge4.last_account_update
  const key = `HIVE:${change}:${send('op1', `HIVE:start:${change}:0`)}`
  await until(`${key} signed by us`, () => signedByUs(key))
  for (const operator of others) await vote(key, operator)
  await until(
    `${key} executed`,
    () => hive.accounts.bridge4.last_account_update !== before
  )
  // Different proposals must be in different blocks
  travel(MINUTE)
}
const real = hive.handler
afterEach(() => {
  hive.handler = real
  // A day later nothing from the previous test is valid
  travel(25 * 60 * MINUTE)
  proposals.clear()
})

test('F27: rejected broadcasts and RPC errors do not stop the node or lose the proposal', async () => {
  let failReads = 6
  let failBroadcasts = 3
  hive.handler = (method, params) => {
    if (
      method.endsWith('get_accounts') &&
      params[0][0] === 'bridge4' &&
      failReads-- > 0
    )
      throw badGateway
    if (method.endsWith('broadcast_transaction') && failBroadcasts-- > 0)
      throw new Error('rejected')
    return real(method, params)
  }
  const key = `HIVE:add-signer:newop:${send(
    'op1',
    'HIVE:start:add-signer:newop:0'
  )}`
  await until('the proposal signed by us', () => signedByUs(key))
  await vote(key, 'op2')
  await until('the new signer', () => signers().includes('newop'))
  await wait(100)
  assert.deepEqual(crashes, [])
})

test('F24: an executed proposal is not signed again after a restart', async () => {
  await execute('add-signer:eve')
  assert.ok(signers().includes('eve'))
  await execute('remove-signer:eve')
  await execute('add-signer:third')
  assert.deepEqual(signers(), ['newop', 'op1', 'op2', 'op3', 'third'])
  restart()
  await wait(1500)
  // op2 also restarts and signs whatever we have
  for (const key of proposals.keys()) await vote(key, 'op2').catch(() => {})
  await wait(500)
  assert.deepEqual(signers(), ['newop', 'op1', 'op2', 'op3', 'third'])
  assert.deepEqual([...proposals.keys()].filter(signedByUs), [])
})

test('F25: two open proposals cannot undo each other', async () => {
  treasury().account_auths = [...names, 'third'].map((name) => [name, 1])
  const before = signers()
  const removal = `HIVE:remove-signer:third:${send(
    'op2',
    'HIVE:start:remove-signer:third:0'
  )}`
  const addition = `HIVE:add-signer:eve:${send(
    'op3',
    'HIVE:start:add-signer:eve:0'
  )}`
  await until('both proposals', () => get(removal)?.trx && get(addition)?.trx)
  await vote(removal, 'op2')
  await vote(addition, 'op3')
  // We approve both
  send('op1', `HIVE:vote:remove-signer:third:${removal.split(':').at(-1)}`)
  send('op1', `HIVE:vote:add-signer:eve:${addition.split(':').at(-1)}`)
  await until('the removal', () => !signers().includes('third'))
  await wait(1500)
  assert.deepEqual(
    signers(),
    before.filter((name: string) => name !== 'third')
  )
  assert.ok(!signedByUs(addition))
  // It works when started again from the new signers
  travel(MINUTE)
  await execute('add-signer:eve')
  assert.ok(signers().includes('eve'))
})

test('F26: a threshold which opens or locks the treasury is never signed', async () => {
  const memos = ['0', '', 'abc', '-1', '1.5', '1e1', '99', ' 0x2'].map(
    (target) => `update-threshold:${target}`
  )
  for (const change of [
    ...memos,
    'add-signer:nobody-here',
    'add-signer:' + 'x'.repeat(40),
    'add-signer:op2',
    'remove-signer:nobody-here',
    'pause:null',
  ]) {
    send('op1', `HIVE:start:${change}:0`, 2 * MINUTE)
  }
  for (const change of memos) {
    send('op1', `ETHHIVE:start:${change}:0`, 2 * MINUTE)
  }
  const last = `HIVE:update-threshold:3:${send(
    'op1',
    'HIVE:start:update-threshold:3:0'
  )}`
  await until('the valid one', () => signedByUs(last))
  assert.deepEqual([...proposals.keys()].filter(signedByUs), [last])
  await vote(last, 'op2')
  await until('the new threshold', () => treasury().weight_threshold === 3)
  assert.deepEqual(crashes, [])
})

test('a memo older than a day is ignored', async () => {
  const change = 'HIVE:start:update-threshold:2:0'
  const old = send('op1', change, 24 * 60 * MINUTE + 5 * MINUTE)
  const block = send('op1', change)
  // It reads the last 8 days
  restart()
  const key = 'HIVE:update-threshold:2'
  await until('the new one signed by us', () => signedByUs(`${key}:${block}`))
  assert.equal(get(`${key}:${old}`), undefined)
})

test('F27: a node which accepts but never shares a broadcast is left', async () => {
  const nodes = [...config.hive.nodes]
  const silent = await serve((method, params) =>
    method.endsWith('broadcast_transaction') ? {} : real(method, params)
  )
  config.hive.nodes = [silent, silent, nodes[0]]
  // The threshold is 3 now
  await execute('remove-signer:eve', ['op2', 'op3'])
  assert.ok(!signers().includes('eve'))
  config.hive.nodes = nodes
})

test('F29: votes and removals use the signers of the contract', async () => {
  // op1 changed the key and is in the contract twice
  const service: any = addedChainServices.ETHHIVE
  const old = ['op1', addressOf('old-op1')] as [string, string]
  eth.signers = [
    ['op1', addressOf('op1')],
    ['op2', addressOf('op2')],
    ['op3', addressOf('other-op3')],
    old,
  ]
  // The service never polled, and a proposal must not use an old list
  service.signers = []
  const ambiguous = `ETHHIVE:remove-signer:op1:${send(
    'op1',
    'ETHHIVE:start:remove-signer:op1:0'
  )}`
  const exact = `ETHHIVE:remove-signer:${old[1]}:${send(
    'op1',
    `ETHHIVE:start:remove-signer:${old[1]}:0`
  )}`
  await until('the proposal signed by us', () => signedByUs(exact))
  assert.equal(get(ambiguous), undefined)
  service.signers = []
  const all = `ETHHIVE:update-threshold:4:${send(
    'op1',
    'ETHHIVE:start:update-threshold:4:0'
  )}`
  await until('the threshold signed by us', () => signedByUs(all))
  const { createdAt } = get(exact)!
  const msgHash = service.hashProposal('remove-signer', createdAt, [old[1]])
  assert.equal((get(exact) as any).msgHash, msgHash)
  // The Hive key of op3 is not the signer in the contract
  const sign = (name: string) =>
    new ethers.SigningKey(keyOf(name).key).sign(msgHash).serialized
  await get(exact)!.vote('op3', sign('op3'))
  assert.ok(!get(exact)!.signatures.has('op3'))
  await get(exact)!.vote('op3', sign('other-op3'))
  assert.ok(get(exact)!.signatures.has('op3'))
})

test('a proposal for an old contract is not signed for the new one', async (t) => {
  const warning = t.mock.method(logger, 'warning')
  const pause = 'ETHHBD:start:pause:null:0'
  const old = send('op1', pause, 60_000)
  // The operators of the new contract can vote for the old proposal
  Object.assign(addedChainServices.ETHHBD, { genesis: old + 1 })
  send('op1', `ETHHBD:vote:pause:null:${old}`)
  const first = `ETHHBD:pause:null:${send('op1', pause, 0)}`
  await until('the first pause of the new one', () => signedByUs(first))
  assert.deepEqual([...proposals.keys()], [first])
  // The vote is not tried again for a day
  const lines = warning.mock.calls.map(({ arguments: args }) => args.join(' '))
  assert.ok(!lines.some((line) => line.includes('unknown proposal')))
})

test('only a proposal which is newer than the last executed one is signed', async () => {
  const start = (change: string, agoMs: number) =>
    `ETHHIVE:${change}:${send('op1', `ETHHIVE:start:${change}:0`, agoMs)}`
  // Only another one about the same signer, the threshold or the pause counts
  const [signer, threshold, pause] = [
    ethers.zeroPadValue(addressOf('op2'), 32),
    ethers.encodeBytes32String('threshold'),
    ethers.encodeBytes32String('pause'),
  ].map((subject) => `lastProposal:${subject}`)
  const changes = {
    'remove-signer:op2': signer,
    'update-threshold:1': threshold,
    'pause:null': pause,
  }
  for (const [change, view] of Object.entries(changes)) {
    const older = start(change, 6 * MINUTE)
    const executed = start(change, 5 * MINUTE)
    const others = Object.keys(changes)
      .filter((other) => other !== change)
      .map((other) => start(other, 7 * MINUTE))
    const all = [older, executed, ...others]
    await until('all signed by us', () => all.every(signedByUs))
    eth.views[view] = get(executed)!.createdAt / 1000
    const areDone = () => Promise.all(all.map((key) => get(key)!.isDone()))
    assert.deepEqual(await areDone(), [true, true, false, false])
    restart()
    const newer = start(change, MINUTE)
    await until('the newer one', () =>
      [newer, ...others].every((key) => signedByUs(key))
    )
    assert.deepEqual([...proposals.keys()].sort(), [newer, ...others].sort())
    eth.views[view] = 0
    travel(25 * 60 * MINUTE)
    proposals.clear()
  }
})

test('F28: a signature which is useless now is not made', async () => {
  const unpause = `ETHHIVE:unpause:null:${send(
    'op1',
    'ETHHIVE:start:unpause:null:0'
  )}`
  const pause = `ETHHIVE:pause:null:${send(
    'op1',
    'ETHHIVE:start:pause:null:0'
  )}`
  await until('the pause signed by us', () => signedByUs(pause))
  await wait(300)
  assert.ok(!signedByUs(unpause))
  // The service never polled, like right after a restart. It must not stop the vote
  eth.views.paused = true
  const block = send('op1', 'ETHHIVE:start:unpause:null:0')
  await until('the unpause', () => signedByUs(`ETHHIVE:unpause:null:${block}`))
  eth.views.paused = false
})
