import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { ethers } from 'ethers'
import { config } from '@/core/config'
import {
  addPayout,
  addressOf,
  authority,
  badGateway,
  baseKeyOf,
  BaseMock,
  HiveMock,
  keyOf,
  noCredits,
  publicKeyOf,
  serve,
  speedUp,
  startMocks,
  travel,
  txHash,
  until,
  watchRejections,
} from './mock'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const crashes = watchRejections()
speedUp(50)
const names = ['op1', 'op2', 'op3', 'op4', 'op5']
const users = ['newop', 'eve', 'third', 'alice']
const hive = new HiveMock(names, 3, users)
const base = new BaseMock()
const allSigners = names.map((name): [string, string] => [
  name,
  addressOf(name),
])
base.signers = allSigners
base.views.multisigThreshold = 3
config.network.operators.updateInterval = 1_000
// We are op1
await startMocks(hive, base, 'op1')

const { operators, startOperators } = await import('@/network/Operators')
const { HiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { Governance, governance: shared } = await import(
  '@/governance/Governance'
)
const { p2pNetwork } = await import('@/network/P2PNetwork')
const { logger } = await import('@/utils/logger')
await startOperators()
for (const service of Object.values(addedChainServices)) {
  await (service as any).readState()
}

let hiveService = new HiveService()
let governance = new Governance()
const stop = (old: any) => {
  Object.assign(hiveService, { poll: () => {} })
  // It keeps the list, because a step which is not over yet looks at all the proposals
  old.processAll = () => {}
  old.process = async () => {}
}
/** The same as restarting the node, which reads the memos of the last day again */
const restart = () => {
  stop(governance)
  const next = (governance = new Governance())
  hiveService = new HiveService()
  hiveService.onTransfer((transfer) => next.addTransfer(transfer))
  hiveService.start()
}
restart()

/** What we send to the peers */
const sent: any[] = []
mock.method(p2pNetwork, 'sendMessage', (message: any) => sent.push(message))
const lines: string[] = []
for (const level of ['info', 'warning'] as const) {
  mock.method(logger, level, (...args: any[]) => lines.push(args.join(' ')))
}
const logged = (text: string) => lines.filter((line) => line.includes(text))

const treasury = () => hive.accounts.bridge4
const signers = () =>
  treasury()
    .active.account_auths.map(([name]: [string]) => name)
    .sort()
const get = (key: string) => governance.proposals.get(key as any) as any
const status = (key: string) => get(key)?.status
const isSigned = (key: string) => !!get(key)?.signatures.has('op1')
/** A proposal can't be executed in the block which starts it, so send it some seconds ago */
const send = (from: string, memo: string, agoMs = 15_000) =>
  hive.transfer(from, '0.001 HIVE', `governance:${memo}`, { agoMs })
/** Start a proposal and return its key */
const start = (from: string, chain: string, change: string, agoMs?: number) =>
  `${chain}:${change}:${send(from, `${chain}:start:${change}:0`, agoMs)}`
/** Vote by memo */
const vote = (key: string, ...voters: string[]) => {
  const [chain, method, target, block] = key.split(':')
  for (const from of voters) {
    send(from, `${chain}:vote:${method}:${target}:${block}`)
  }
}
/** The node of another operator signs and shares it */
const sign = (key: string, ...others: string[]) =>
  Promise.all(
    others.map((name) => {
      const { trx, msgHash } = get(key)
      const signature = trx
        ? keyOf(name).sign(trx.digest().digest).customToString()
        : baseKeyOf(name).sign(msgHash).serialized
      return get(key).addSignature(name, signature)
    })
  )
/** Everything until it is executed on Hive */
const execute = async (change: string, voters = ['op1', 'op2', 'op3']) => {
  const key = start(voters[0], 'HIVE', change)
  vote(key, ...voters.slice(1))
  await until(`${key} signed by us`, () => isSigned(key))
  await sign(key, ...voters.slice(1))
  await until(`${key} executed`, () => status(key) === 'executed')
  // Different proposals must be in different blocks
  travel(MINUTE)
  return key
}
/** Two more rounds of the loop, so all of them had their turn */
const rounds = async () => {
  const last = governance as any
  for (let i = 0; i < 2; i++) {
    const { proposals } = last
    let seen = false
    // The loop reads the list at the start of every round
    const values = proposals[Symbol.iterator].bind(proposals)
    proposals[Symbol.iterator] = () => {
      seen = true
      return values()
    }
    await until('a round', () => seen)
    delete proposals[Symbol.iterator]
  }
}

const realHive = hive.handler
const realBase = base.handler
afterEach(async () => {
  hive.handler = realHive
  base.handler = realBase
  base.signers = allSigners
  base.views = { multisigThreshold: 3, paused: false }
  treasury().active = authority(
    3,
    Object.fromEntries(names.map((name) => [name, 1]))
  )
  for (const name of [...names, ...users]) hive.addAccount(name)
  await until('the old operators', () =>
    names.every((name) => operators.get(name)?.publicKey === publicKeyOf(name))
  )
  for (const service of Object.values(addedChainServices)) {
    Object.assign(service, { genesis: 1 })
    await (service as any).readState()
  }
  // A day later nothing from this test is valid
  travel(DAY + 60 * MINUTE)
  governance.proposals.clear()
  shared.proposals.clear()
  sent.length = lines.length = 0
  assert.deepEqual(crashes, [])
})

test('errors and refused broadcasts lose nothing, and each one is logged once', async () => {
  let failReads = 12
  let failBroadcasts = 9
  hive.handler = (method, params) => {
    if (method.endsWith('get_accounts') && failReads-- > 0) throw badGateway
    if (method.endsWith('broadcast_transaction') && failBroadcasts-- > 0) {
      throw new Error(`refused ${failBroadcasts}`)
    }
    return realHive(method, params)
  }
  await execute('add-signer:newop')
  assert.ok(signers().includes('newop'))
  assert.ok(failBroadcasts < 0)
  assert.equal(logged(': refused').length, 1)
})

test('a node which accepts but never shares a broadcast is left', async () => {
  const nodes = [...config.hive.nodes]
  const silent = await serve((method, params) =>
    method.endsWith('broadcast_transaction') ? {} : realHive(method, params)
  )
  config.hive.nodes = [silent, silent, nodes[0]]
  await execute('remove-signer:op5')
  config.hive.nodes = nodes
})

test('only the memo of our own operator makes us sign', async () => {
  const pause = start('op2', 'BASEHIVE', 'pause:null')
  const change = start('op2', 'HIVE', 'add-signer:eve')
  vote(change, 'op3', 'op4')
  await until(
    'both ready',
    () =>
      status(pause) === 'has 0 of 1 signatures' &&
      status(change) === 'has 0 of 3 signatures'
  )
  await rounds()
  assert.ok(!isSigned(pause) && !isSigned(change))
  vote(pause, 'op1')
  vote(change, 'op1')
  await until('ours', () => isSigned(pause) && isSigned(change))
  // The peers get it once
  const shared = sent.filter(({ type }) => type === 'GOVERNANCE')
  assert.deepEqual(
    shared.map(({ data }) => [data.operator, data.proposalKey]).sort(),
    [
      ['op1', pause],
      ['op1', change],
    ].sort()
  )
})

test('on Hive nobody signs before enough of the signers after it voted', async () => {
  const signedAfter = async (change: string, ...voters: string[]) => {
    const key = start(voters[0], 'HIVE', change)
    for (const [i, voter] of voters.entries()) {
      if (i > 0) vote(key, voter)
      const count = `has ${i + 1} of ${get(key)?.requiredVotes} votes`
      if (i < voters.length - 1) {
        await until(`vote ${i + 1}`, () => get(key)?.memos.size === i + 1)
        if (i === voters.length - 2) await rounds()
        assert.ok(!isSigned(key), `${change} after ${count}`)
      }
    }
    await until(change, () => isSigned(key))
    travel(DAY)
    await until('its end', () => !get(key))
  }
  await signedAfter('add-signer:newop', 'op1', 'op2', 'op3')
  // The one who is removed doesn't count
  await signedAfter('remove-signer:op5', 'op5', 'op1', 'op2', 'op3')
  // Neither does the new one, otherwise one operator could bring two votes
  await signedAfter('add-signer:newop', 'op1', 'newop', 'op2', 'op3')
  // Neither does anyone else or a second memo
  await signedAfter('add-signer:newop', 'op1', 'alice', 'op2', 'op4')
  // As many as it asks for, so they can reach it
  await signedAfter('update-threshold:4', 'op1', 'op2', 'op3', 'op4')
  // Also as many as before, otherwise old votes of a few would be enough after it
  await signedAfter('update-threshold:2', 'op1', 'op2', 'op3')
})

test('a second memo of the same operator is not a second vote', async () => {
  const key = start('op1', 'HIVE', 'add-signer:newop')
  vote(key, 'op1', 'op1', 'op2')
  await until('all of them', () => get(key)?.memos.size === 2)
  await rounds()
  assert.match(status(key), /^has 2 of 3 votes/)
  assert.ok(!isSigned(key))
})

test('the same start again in the same block is a vote', async () => {
  const key = start('op1', 'HIVE', 'add-signer:newop')
  await until('the first', () => get(key))
  const { blockNum, createdAt: timestamp } = get(key).start
  const memo = 'governance:HIVE:start:add-signer:newop:0'
  governance.addTransfer({ from: 'op2', memo, blockNum, timestamp } as any)
  assert.deepEqual([...get(key).memos.keys()], ['op1', 'op2'])
})

test('only the first Hive change with enough votes is signed, also after a restart', async () => {
  // After a restart we read our own start before anything about the other one
  const removal = start('op1', 'HIVE', 'remove-signer:op5')
  const addition = start('op3', 'HIVE', 'add-signer:eve')
  // The second one has enough votes first
  vote(removal, 'op1')
  vote(addition, 'op1', 'op4')
  vote(removal, 'op3', 'op4')
  // The first memo of an operator counts, otherwise this would change the order
  vote(addition, 'op4')
  const check = async () => {
    await until('the first', () => isSigned(addition))
    await rounds()
    assert.ok(!isSigned(removal))
    assert.equal(
      status(removal),
      `waits, ${addition} had enough votes before it`
    )
  }
  await check()
  // The requests about the first one fail
  const block = Number(addition.split(':').at(-1))
  hive.handler = (method, params) => {
    if (method.endsWith('get_block_header') && params[0] === block) {
      throw badGateway
    }
    return realHive(method, params)
  }
  restart()
  await until('the failure', () =>
    status(addition)?.includes('get_block_header')
  )
  await rounds()
  assert.ok(!isSigned(removal))
  hive.handler = realHive
  await check()
  await sign(addition, 'op3', 'op4')
  await until('the first', () => status(addition) === 'executed')
  await until('the other', () => get(removal).hasEnded)
  assert.match(status(removal), /^too late/)
  assert.deepEqual(signers(), [...names, 'eve'].sort())
  // It works when started again from the new signers
  travel(MINUTE)
  await execute('remove-signer:op5')
  assert.ok(!signers().includes('op5'))
})

test('a change is not signed if the first one is executed while we ask Hive about it', async () => {
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  hive.handler = async (method, params) => {
    if (method.endsWith('get_accounts') && params[0].includes('eve')) await held
    return realHive(method, params)
  }
  const first = start('op2', 'HIVE', 'remove-signer:op5')
  vote(first, 'op3', 'op4')
  const second = start('op1', 'HIVE', 'add-signer:eve')
  vote(second, 'op2', 'op3')
  await until('all memos', () => get(second)?.memos.size === 3)
  await until('the first', () => get(first).trx)
  await sign(first, 'op2', 'op3', 'op4')
  vote(first, 'op1')
  await until('the change', () => !signers().includes('op5'))
  // Our memo doesn't wait for the loop, which still asks about the other one
  vote(first, 'op1')
  await until('its end', () => get(first).hasEnded)
  answer()
  await until('the other', () => get(second).hasEnded)
  assert.ok(!isSigned(second))
})

test('the next Hive change follows when the first one is refused or a day old', async () => {
  hive.accounts.eve.active = authority(1, { op2: 1 })
  const refused = start('op1', 'HIVE', 'add-signer:eve')
  vote(refused, 'op2', 'op3')
  const first = start('op1', 'HIVE', 'add-signer:third', 10_000)
  vote(first, 'op2', 'op3')
  await until('the first valid one', () => isSigned(first))
  assert.ok(get(refused).hasEnded)
  travel(60 * MINUTE)
  const second = start('op1', 'HIVE', 'add-signer:newop')
  vote(second, 'op2', 'op3')
  await until('the second', () => status(second)?.startsWith('waits'))
  assert.ok(!isSigned(second))
  travel(DAY - 30 * MINUTE)
  await until('its turn', () => isSigned(second))
  assert.equal(get(first), undefined)
  assert.equal(logged(`${first} is a day old: has 1 of 3 signatures`).length, 1)
})

test('after a restart only what is still valid is signed', async () => {
  const old = start('op1', 'HIVE', 'add-signer:third', DAY + 5 * MINUTE)
  const added = await execute('add-signer:eve')
  const removed = await execute('remove-signer:eve')
  restart()
  // The memos are handled in their order
  const last = start('op1', 'HIVE', 'add-signer:third')
  vote(last, 'op2', 'op3')
  await until('the last one', () => isSigned(last))
  await rounds()
  for (const key of [added, removed]) {
    assert.ok(!isSigned(key))
    assert.match(status(key), /^too late/)
  }
  assert.equal(get(old), undefined)
  // Our vote for something that has ended can't be meant
  vote(added, 'op1')
  await until('the hint', () => logged('does nothing: too late').length === 1)
})

test('a change in the block of the last one or before it is not signed', async () => {
  const key = start('op1', 'HIVE', 'add-signer:eve')
  const block = Number(key.split(':').at(-1))
  const time = new Date(block * 3000).toISOString().slice(0, -5)
  treasury().last_account_update = time
  vote(key, 'op2', 'op3')
  await until('its end', () => get(key)?.hasEnded)
  assert.ok(!isSigned(key))
})

test('a change which opens or locks the treasury is never signed', async () => {
  // op1 could sign for both of them
  hive.accounts.eve.active = authority(1, { op1: 1 })
  hive.accounts.third.active = authority(1, { op1: 1 }, { third: 1 })
  hive.accounts.alice.active = authority(1, {}, { op1: 1 })
  hive.accounts.newop.active = authority(2, {}, { a: 1, b: 1 })
  const isRefused = async (change: string) => {
    const key = start('op1', 'HIVE', change)
    vote(key, 'op2', 'op3', 'op4', 'op5')
    await until(change, () => get(key)?.hasEnded)
    assert.ok(!isSigned(key), change)
  }
  for (const change of [
    'add-signer:eve',
    'add-signer:third',
    'add-signer:alice',
    'add-signer:newop',
    'add-signer:nobody-here',
    'add-signer:op2',
    'remove-signer:nobody-here',
    'update-threshold:3',
    'pause:null',
  ]) {
    await isRefused(change)
  }
  // More than the signers can't get enough votes
  const high = start('op1', 'HIVE', 'update-threshold:6')
  vote(high, 'op2', 'op3', 'op4', 'op5')
  await until('all votes', () => /^has 5 of 6 votes/.test(status(high)))
  assert.ok(!isSigned(high))
})

test('a wrong memo of our operator is told, and is nothing', async () => {
  const memos = [
    ...['', '0', '1', '01', '100', 'abc', '-1', '2.5', '2e0', ' 0x2'].map(
      (threshold) => `HIVE:start:update-threshold:${threshold}:0`
    ),
    'BASEHIVE:start:update-threshold:1:0',
    'HIVE:start:add-signer:' + 'x'.repeat(17) + ':0',
    'HIVE:start:add-signer:Eve:0',
    'HIVE:start:add-signer:eve',
    'HIVE:start:add-signer:eve:0:0',
    'HIVE:begin:add-signer:eve:0',
    'HIVE:start:add_signer:eve:0',
    'HIVE:vote:add-signer:eve:x',
    'HIVE:vote:add-signer:eve:5',
    'BASE:start:pause:null:0',
    'BASEHIVE:start:pause::0',
    'BASEHIVE:start:pause:op1:0',
  ]
  for (const memo of memos) send('op1', memo)
  await until(
    'the hints',
    () => logged('does nothing yet').length === memos.length
  )
  assert.equal(governance.proposals.size, 0)
  // Others see it in their own log
  send('op2', memos[0])
  const last = start('op2', 'BASEHIVE', 'pause:null')
  await until('the last one', () => get(last))
  assert.equal(logged('does nothing').length, memos.length)
})

test('only somebody who can vote makes a proposal, whenever they became a signer', async () => {
  const other = start('eve', 'BASEHIVE', 'pause:null')
  const change = start('eve', 'HIVE', 'remove-signer:op2')
  const pause = start('op2', 'BASEHIVE', 'pause:null')
  await until('the pause', () => status(pause))
  await rounds()
  assert.deepEqual([status(other), status(change)], ['', ''])
  // Now she is one there, and nobody told us before the memo
  base.signers = [...allSigners, ['eve', addressOf('eve')]]
  await (addedChainServices.BASEHIVE as any).readState()
  await until('hers', () => status(other))
  assert.deepEqual(get(other).voters, ['eve'])
  assert.equal(status(change), '')
})

test('memos of other people cost no request', async () => {
  // One would hold up the loop for longer than we wait here
  hive.handler = (method, params) =>
    method.endsWith('get_accounts')
      ? new Promise(() => {})
      : realHive(method, params)
  const other = start('eve', 'HIVE', 'remove-signer:op2')
  const pause = start('op2', 'BASEHIVE', 'pause:null')
  await until('the pause', () => status(pause), 3_000)
  assert.equal(status(other), '')
})

test('a pause is signed at once, whatever else is slow or fails', async () => {
  // A round of the loop never ends, because the nodes of both chains are silent
  const silent = new Promise(() => {})
  base.handler = () => silent
  hive.handler = (method, params) =>
    method.endsWith('get_accounts') ? silent : realHive(method, params)
  const others = [
    start('op1', 'HIVE', 'add-signer:eve'),
    start('op1', 'BASEHIVE', 'add-signer:eve'),
    start('op2', 'BASEHIVE', 'unpause:null'),
  ]
  await until('the others', () => others.every(get))
  const pause = start('op1', 'BASEHIVE', 'pause:null')
  await until('the pause', () => isSigned(pause))
  assert.equal(status(pause), 'ready, anyone can send it to the contract')
  assert.ok(!others.some(isSigned))
})

/** A node whose loop doesn't run, so a test decides about every step */
const createQuiet = () => {
  const quiet: any = new Governance()
  quiet.processAll = () => {}
  const blockNum = Math.floor(Date.now() / 3000) - 5
  const send = (
    from: string,
    chain: string,
    change: string,
    isStart = false
  ) => {
    const end = isStart ? `start:${change}:0` : `vote:${change}:${blockNum}`
    const memo = `governance:${chain}:${end}`
    quiet.addTransfer({ from, memo, blockNum, timestamp: blockNum * 3000 })
    return quiet.proposals.get(`${chain}:${change}:${blockNum}`)
  }
  return { quiet, send }
}

test('an old answer which comes late neither signs a change nor hides its end', async () => {
  const { quiet, send } = createQuiet()
  const change = send('op2', 'HIVE', 'add-signer:eve', true)
  for (const name of ['op3', 'op4']) send(name, 'HIVE', 'add-signer:eve')
  await quiet.process(change)
  assert.equal(change.status, 'has 0 of 3 signatures')
  const pause = send('op1', 'BASEHIVE', 'pause:null', true)
  await until('the pause', () => pause.signatures.has('op1'))
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  const asked: string[] = []
  const hold =
    (real: typeof realHive): typeof realHive =>
    async (method, params) => {
      const old = structuredClone(real(method, params))
      asked.push(method)
      await held
      return old
    }
  hive.handler = hold(realHive)
  base.handler = hold(realBase)
  // Our own vote reads the old treasury, and the loop the old contract
  send('op1', 'HIVE', 'add-signer:eve')
  const late = quiet.process(pause)
  const count = (name: string) => asked.filter((m) => m === name).length
  await until(
    'the questions to all the nodes',
    () => count('condenser_api.get_accounts') >= 3 && count('eth_call') >= 3
  )
  hive.handler = realHive
  base.handler = realBase
  const time = new Date(Date.now()).toISOString().slice(0, -5)
  treasury().last_account_update = time
  base.views[`lastProposal:${ethers.encodeBytes32String('pause')}`] =
    pause.start.createdAt / 1000
  const other = send('op2', 'HIVE', 'remove-signer:op5', true)
  await Promise.all([quiet.process(other), quiet.process(pause)])
  assert.ok(other.hasEnded)
  assert.equal(pause.status, 'executed')
  answer()
  await late
  await until('the end', () => change.hasEnded)
  assert.ok(!change.signatures.has('op1'))
  assert.equal(pause.status, 'executed')
})

test('a change is never built on the treasury from before the last one', async () => {
  const { quiet, send } = createQuiet()
  const { last_account_update: old } = treasury()
  const before = Math.floor(Date.now() / 3000) * 3000 - 60_000
  treasury().last_account_update = new Date(before).toISOString().slice(0, -5)
  const change = send('op1', 'HIVE', 'add-signer:eve', true)
  await until('the last change is seen', () => change.status)
  treasury().last_account_update = old
  for (const name of ['op2', 'op3']) send(name, 'HIVE', 'add-signer:eve')
  await quiet.process(change)
  assert.match(change.status, /old state/)
  assert.ok(!change.signatures.has('op1'))
  treasury().last_account_update = new Date(before).toISOString().slice(0, -5)
  await quiet.process(change)
  assert.ok(change.signatures.has('op1'))
})

test('a vote counts also if the nodes agree about the start only after it', () => {
  const { quiet, send } = createQuiet()
  for (const name of ['op2', 'op3', 'op4']) send(name, 'HIVE', 'add-signer:eve')
  const other = send('op2', 'HIVE', 'add-signer:third', true)
  for (const name of ['op3', 'op4']) send(name, 'HIVE', 'add-signer:third')
  const change = send('alice', 'HIVE', 'add-signer:eve', true)
  assert.deepEqual([...change.memos.keys()].sort(), [
    'alice',
    'op2',
    'op3',
    'op4',
  ])
  // The other one can be signed already, so this one must not come before it
  assert.ok(
    Math.min(...change.memos.values()) > Math.max(...other.memos.values())
  )
  // A vote for a block in the future could wait there for longer than a day
  const blockNum = Math.floor(Date.now() / 3000) - 5
  const timestamp = blockNum * 3000
  const vote = `governance:BASEHIVE:vote:pause:null:${blockNum + 1}`
  quiet.addTransfer({ from: 'op2', memo: vote, blockNum, timestamp })
  const start = 'governance:BASEHIVE:start:pause:null:0'
  quiet.addTransfer({
    from: 'op3',
    memo: start,
    blockNum: blockNum + 1,
    timestamp,
  })
  const pause = quiet.proposals.get(`BASEHIVE:pause:null:${blockNum + 1}`)
  assert.deepEqual([...pause.memos.keys()], ['op3'])
})

test('a stranger with the same start in the same block does not stop a pause', async () => {
  const { send } = createQuiet()
  send('eve', 'BASEHIVE', 'pause:null', true)
  const pause = send('op1', 'BASEHIVE', 'pause:null', true)
  await until('ours', () => pause.signatures.has('op1'))
  assert.deepEqual(pause.voters, ['op1'])
})

test('nobody can keep the nodes busy with many memos, except for our own', () => {
  // Noon, so everything of this day is still valid
  travel(DAY * 1.5 - (Date.now() % DAY))
  const midnight = Date.now() - DAY / 2
  const { quiet } = createQuiet()
  const send = (from: string, memo: string, timestamp: number) => {
    const blockNum = timestamp / 3000
    quiet.addTransfer({ from, memo: `governance:${memo}`, blockNum, timestamp })
  }
  const start = 'BASEHBD:start:update-threshold:4:0'
  const countOf = (name: string) =>
    [...quiet.proposals.values()].filter(({ memos }) => memos.has(name)).length
  for (let i = 0; i < 101; i++) {
    const time = midnight + i * MINUTE
    send('op1', start, time)
    // op2 votes for the starts of others and starts some too
    send('eve', start, time + 3000)
    const block = (time + 3000) / 3000
    send('op2', `BASEHBD:vote:update-threshold:4:${block}`, time + 6000)
    if (i % 2) send('op2', start, time + 9000)
  }
  assert.deepEqual(['op1', 'eve', 'op2'].map(countOf), [101, 100, 100])
  // The others don't count this one, and then we would wait for another change than they
  send('op1', 'HIVE:start:add-signer:eve:0', midnight + 101 * MINUTE)
  assert.equal(countOf('op1'), 101)
  assert.equal(logged('add-signer:eve:0 does nothing: too many').length, 1)
  // The ones which are too old count too, so it is the same after a restart
  for (let i = 0; i < 100; i++) send('op3', start, midnight - DAY + i * MINUTE)
  send('op3', start, midnight - MINUTE)
  assert.equal(countOf('op3'), 0)
  send('op3', start, midnight)
  assert.equal(countOf('op3'), 1)
})

test('only a signature which counts is shared', async () => {
  const { quiet, send } = createQuiet()
  const removal = send('op1', 'BASEHIVE', 'remove-signer:op1', true)
  await quiet.process(removal)
  assert.equal(removal.status, 'has 0 of 3 signatures')
  assert.ok(!sent.some(({ type }) => type === 'GOVERNANCE'))
})

test('an ended proposal costs no more requests', async (t) => {
  base.views[`lastProposal:${ethers.encodeBytes32String('pause')}`] =
    Math.floor(Date.now() / 1000)
  const { BASEHIVE } = addedChainServices
  const { mock: ask } = t.mock.method(BASEHIVE, 'getLastProposal')
  const pause = start('op2', 'BASEHIVE', 'pause:null')
  await until('its end', () => get(pause)?.hasEnded)
  const before = ask.callCount()
  assert.ok(before > 0)
  await rounds()
  assert.equal(ask.callCount(), before)
})

test('a pause is also signed during a pause', async () => {
  base.views.paused = true
  await (addedChainServices.BASEHIVE as any).readState()
  const pause = start('op1', 'BASEHIVE', 'pause:null')
  await until('ours', () => isSigned(pause))
})

test('the signatures for a contract are the ones which it accepts', async () => {
  base.signers = [
    ...allSigners.slice(0, 2),
    ['op3', addressOf('other-op3')],
    // Not an operator on Hive anymore
    ['op6', addressOf('op6')],
  ]
  await (addedChainServices.BASEHIVE as any).readState()
  const removal = start('op6', 'BASEHIVE', 'remove-signer:op6')
  vote(removal, 'op1')
  await until('ours', () => isSigned(removal))
  assert.deepEqual(get(removal).args, ['op6'])
  // The Hive key of op3 is not the signer in the contract, and op6 can't help himself
  assert.deepEqual(await sign(removal, 'op3', 'op6'), ['invalid', 'ignored'])
  const { msgHash } = get(removal)
  const other = baseKeyOf('other-op3').sign(msgHash)
  await get(removal).addSignature('op3', other.serialized)
  await sign(removal, 'op2')
  await until('it is ready', () => status(removal).startsWith('ready'))
  assert.deepEqual(get(removal).signatures.operators, ['op1', 'op3', 'op2'])
  // The contract doesn't count op2 anymore
  base.signers = base.signers.filter(([name]) => name !== 'op2')
  await (addedChainServices.BASEHIVE as any).readState()
  await until('one less', () => status(removal) === 'has 2 of 3 signatures')
})

test('missing signatures are asked for again and again', async () => {
  const pause = start('op2', 'BASEHIVE', 'pause:null')
  const requests = () =>
    sent.filter(
      ({ type, data }) =>
        type === 'REQUEST_GOVERNANCE' && data.proposalKey === pause
    ).length
  await until('three times', () => requests() >= 3)
  await sign(pause, 'op2')
  await until('ready', () => status(pause).startsWith('ready'))
  const before = requests()
  await rounds()
  assert.equal(requests(), before)
})

test('who was just removed can be added again', async () => {
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  // The next update of our list of operators has to wait
  hive.handler = async (method, params) => {
    if (method.endsWith('get_accounts') && params[0][0] !== 'bridge4')
      await held
    return realHive(method, params)
  }
  await execute('remove-signer:op5')
  const again = start('op1', 'HIVE', 'add-signer:op5')
  await until('it is open', () => status(again)?.startsWith('has 1 of 3 votes'))
  assert.ok(operators.has('op5'))
  answer()
})

test('the signature of a removed operator is dropped on Hive too', async () => {
  const key = start('op1', 'HIVE', 'add-signer:eve')
  vote(key, 'op2', 'op3')
  await until('ours', () => isSigned(key))
  await sign(key, 'op2')
  hive.accounts.op2.active = authority(1, {}, { 'new-op2': 1 })
  await until('one less', () => !get(key).signatures.has('op2'))
})

test('a new key in a contract shows the old one, and waits for slow nodes', async () => {
  // Most Hive nodes still show the old key, which the contract has
  const same = start('op1', 'BASEHIVE', 'add-signer:op3')
  await until('it waits', () =>
    status(same)?.includes('already the one of op3')
  )
  assert.ok(!isSigned(same))
  hive.accounts.op3.active = authority(1, {}, { 'new-op3': 1 })
  await until('ours', () => isSigned(same))
  const { args, replaces } = get(same)
  assert.deepEqual(args, [addressOf('new-op3'), 'op3'])
  assert.equal(replaces, addressOf('op3'))
  assert.equal(logged(`replaces the key ${replaces} by ${args[0]}`).length, 1)
  // The key of another signer, more than one key, and nobody
  hive.accounts.eve.active = authority(1, {}, { op2: 1 })
  hive.accounts.third.active = authority(1, {}, { third: 1, more: 1 })
  const keys = [
    'add-signer:eve',
    'add-signer:third',
    'add-signer:nobody-here',
    'remove-signer:eve',
  ].map((change) => start('op1', 'BASEHIVE', change))
  await until('all', () => keys.every(status))
  assert.deepEqual(keys.map(status), [
    'the key of eve is already the one of op2',
    'third must have one key as active authority',
    'nobody-here must have one key as active authority',
    'eve is not a signer of the contract',
  ])
  assert.ok(!keys.some(isSigned))
  // Not known yet
  const added = start('op1', 'BASEHIVE', 'add-signer:newop')
  await until('a new one', () => isSigned(added))
  assert.equal(get(added).replaces, undefined)
})

test('a proposal for an old contract is not signed for the new one', async () => {
  const old = start('op1', 'BASEHBD', 'pause:null', MINUTE)
  const block = Number(old.split(':').at(-1))
  await until('it is read', () => get(old))
  Object.assign(addedChainServices.BASEHBD, { genesis: block + 1 })
  restart()
  // The operators of the new contract can vote for the old proposal
  vote(old, 'op1')
  const first = start('op1', 'BASEHBD', 'pause:null', 0)
  await until('the first pause of the new one', () => isSigned(first))
  assert.deepEqual([...governance.proposals.keys()], [first])
})

test('a contract proposal ends when it or a newer one is executed', async () => {
  // Only another one about the same signer, the threshold or the pause counts
  const [signer, threshold, pause] = [
    ethers.id('op2'),
    ethers.encodeBytes32String('threshold'),
    ethers.encodeBytes32String('pause'),
  ].map((subject) => `lastProposal:${subject}`)
  const views = {
    'remove-signer:op2': signer,
    'update-threshold:2': threshold,
    'unpause:null': pause,
  }
  for (const [change, view] of Object.entries(views)) {
    const open = (agoMs: number, what = change) =>
      start('op1', 'BASEHIVE', what, agoMs)
    const older = open(6 * MINUTE)
    const executed = open(5 * MINUTE)
    const others = Object.keys(views)
      .filter((other) => other !== change)
      .map((other) => open(4 * MINUTE, other))
    const newer = open(MINUTE)
    await until('all', () =>
      [older, executed, newer, ...others].every(isSigned)
    )
    base.views[view] = get(executed).start.createdAt / 1000
    const check = async () => {
      await until('the end', () => status(executed) === 'executed')
      await until('of both', () => status(older)?.includes('newer one'))
      await until('the others', () => [newer, ...others].every(isSigned))
      assert.ok(![newer, ...others].some((key) => get(key).hasEnded))
    }
    await check()
    restart()
    await check()
    assert.ok(!isSigned(older) && !isSigned(executed))
    base.views[view] = 0
    travel(DAY + 60 * MINUTE)
    governance.proposals.clear()
  }
})

test('payouts leave the resource credits to a change of the signers', async () => {
  const { pendingUnwraps } = await import('@/core/Unwraps')
  let hasCredits = false
  hive.handler = (method, params) => {
    const [type] = params[0]?.operations?.[0] ?? []
    if (type === 'account_update' && !hasCredits) throw new Error(noCredits(1))
    return realHive(method, params)
  }
  const burn = await addPayout(txHash('credits'), 'alice')
  // The loop of the real node uses this one
  stop(governance)
  governance = shared
  const key = start('op1', 'HIVE', 'add-signer:eve')
  vote(key, 'op2', 'op3')
  for (const [, { op, block }] of hive.history.slice(-3)) {
    shared.addTransfer({ ...op[1], blockNum: block, timestamp: block * 3000 })
  }
  await until('ours', () => isSigned(key))
  await sign(key, 'op2', 'op3')
  await until('it needs credits', () => get(key).needsCredits)
  for (const name of ['op2', 'op3']) {
    const signature = keyOf(name).sign(burn.payout!.digest).customToString()
    burn.payout!.addSignature(name, signature)
  }
  const pay = () => (pendingUnwraps as any).process(burn)
  await pay()
  assert.match(burn.status, /credits for new signers/)
  assert.equal(hive.payouts.length, 0)
  hasCredits = true
  await until('the change', () => signers().includes('eve'))
  await until('its end', () => get(key).hasEnded)
  await pay()
  assert.equal(hive.payouts.length, 1)
  governance = new Governance()
  restart()
})
