import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { ethers } from 'ethers'
import { config } from '@/core/config'
import {
  authority,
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
const hive = new HiveMock(names, 2, ['newop', 'eve', 'third', 'dan', 'fay', 'gus'])
const eth = new EthMock()
const addressOf = (name: string) =>
  ethers.computeAddress(new ethers.SigningKey(keyOf(name).key))
eth.signers = names.map((name) => [name, addressOf(name)])
await startMocks(hive, eth, 'op1')

const { operators } = await import('@/network/Operators')
const { HiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { Governance } = await import('@/governance/Governance')
const { logger } = await import('@/utils/logger')
await until('operators', () => operators.size === 3)

let hiveService = new HiveService()
let governance = new Governance()
/** The same as restarting the node, which reads the memos of the last day again */
const restart = () => {
  // Stop the old node
  Object.assign(hiveService, { poll: () => {} })
  governance.proposals.clear()
  const next = (governance = new Governance())
  hiveService = new HiveService()
  hiveService.onTransfer((transfer) => next.addTransfer(transfer))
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
const get = (key: string) => governance.proposals.get(key as any)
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
  governance.proposals.clear()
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
  // The memos are handled in their order, so all the others are done after this one
  const change = 'update-threshold:2'
  const last = `HIVE:${change}:${send('op1', `HIVE:start:${change}:0`)}`
  await until('the last one', () => signedByUs(last))
  assert.deepEqual([...governance.proposals.keys()], [last])
})

test('F25: two open proposals cannot undo each other', async () => {
  hive.accounts.bridge4.active = authority(2, {
    op1: 1,
    op2: 1,
    op3: 1,
    third: 1,
  })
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
  const { signatures } = get(addition)!
  await vote(removal, 'op2')
  await vote(addition, 'op3')
  // We approve both
  send('op1', `HIVE:vote:remove-signer:third:${removal.split(':').at(-1)}`)
  send('op1', `HIVE:vote:add-signer:eve:${addition.split(':').at(-1)}`)
  await until('the removal', () => !signers().includes('third'))
  await until('the end of the other one', () => !get(addition))
  assert.deepEqual(
    signers(),
    before.filter((name: string) => name !== 'third')
  )
  // Another node could broadcast it with our signature
  assert.ok(!signatures.has('op1'))
  // It works when started again from the new signers
  travel(MINUTE)
  await execute('add-signer:eve')
  assert.ok(signers().includes('eve'))
})

test('F26: a threshold which opens or locks the treasury is never signed', async () => {
  const memos = ['0', '1', '', 'abc', '-1', '1.5', '1e1', '99', ' 0x2'].map(
    (target) => `update-threshold:${target}`
  )
  // op1 could sign for both of them
  hive.accounts.dan.active = authority(1, { op1: 1 })
  hive.accounts.fay.active = authority(1, { op1: 1 }, { fay: 1 })
  hive.accounts.gus.active = authority(1, {}, { op1: 1 })
  for (const change of [
    ...memos,
    'add-signer:dan',
    'add-signer:fay',
    'add-signer:gus',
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
  assert.deepEqual([...governance.proposals.keys()].filter(signedByUs), [last])
  await vote(last, 'op2')
  await until('the new threshold', () => treasury().weight_threshold === 3)
  assert.deepEqual(crashes, [])
})

test('a memo older than a day is ignored', async () => {
  const change = 'HIVE:start:update-threshold:2:0'
  const old = send('op1', change, 24 * 60 * MINUTE + 5 * MINUTE)
  const block = send('op1', change)
  // It reads the last 30 days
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
  const service: any = addedChainServices.ETHHIVE
  eth.signers = [
    ['op1', addressOf('op1')],
    ['op2', addressOf('op2')],
    ['op3', addressOf('other-op3')],
    // Not an operator on Hive anymore
    ['op4', addressOf('op4')],
  ]
  // A proposal must not use an old list
  const old = eth.signers.slice(0, 3)
  service.signers = old
  const start = (change: string) =>
    `ETHHIVE:${change}:${send('op1', `ETHHIVE:start:${change}:0`)}`
  const unknown = start('remove-signer:eve')
  const removal = start('remove-signer:op4')
  await until('the removal signed by us', () => signedByUs(removal))
  assert.equal(get(unknown), undefined)
  service.signers = old
  const threshold = start('update-threshold:4')
  await until('the threshold signed by us', () => signedByUs(threshold))
  const { args, msgHash, signatures } = get(removal)!
  assert.deepEqual(args, ['op4'])
  const vote = (name: string, key = name) =>
    get(removal)!.vote(
      name,
      new ethers.SigningKey(keyOf(key).key).sign(msgHash!).serialized
    )
  // The Hive key of op3 is not the signer in the contract
  assert.equal(await vote('op3'), 'invalid')
  assert.equal(await vote('op3', 'other-op3'), 'added')
  // The contract doesn't count the vote of who is removed
  assert.equal(await vote('op4'), 'ignored')
  assert.deepEqual(signatures.operators, ['op1', 'op3'])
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
  assert.deepEqual([...governance.proposals.keys()], [first])
  // The vote is not tried again for a day
  const lines = warning.mock.calls.map(({ arguments: args }) => args.join(' '))
  assert.ok(!lines.some((line) => line.includes('unknown proposal')))
})

test('only a proposal which is newer than the last executed one is signed', async () => {
  const start = (change: string, agoMs: number) =>
    `ETHHIVE:${change}:${send('op1', `ETHHIVE:start:${change}:0`, agoMs)}`
  // Only another one about the same signer, the threshold or the pause counts
  const [signer, threshold, pause] = [
    ethers.id('op2'),
    ethers.encodeBytes32String('threshold'),
    ethers.encodeBytes32String('pause'),
  ].map((subject) => `lastProposal:${subject}`)
  const changes = {
    'remove-signer:op2': signer,
    'update-threshold:2': threshold,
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
    eth.views[view] = get(executed)!.start.createdAt / 1000
    const areDone = () => Promise.all(all.map((key) => get(key)!.isDone()))
    assert.deepEqual(await areDone(), [true, true, false, false])
    restart()
    const newer = start(change, MINUTE)
    await until('the newer one', () =>
      [newer, ...others].every((key) => signedByUs(key))
    )
    assert.deepEqual([...governance.proposals.keys()].sort(), [newer, ...others].sort())
    eth.views[view] = 0
    travel(25 * 60 * MINUTE)
    governance.proposals.clear()
  }
})

test('a pause is also signed during a pause', async () => {
  eth.views.paused = true
  const service: any = addedChainServices.ETHHIVE
  await service.readState()
  const pause = `ETHHIVE:pause:null:${send(
    'op1',
    'ETHHIVE:start:pause:null:0'
  )}`
  await until('the pause signed by us', () => signedByUs(pause))
  eth.views.paused = false
})
