import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { ethers } from 'ethers'
import { config } from '@/core/config'
import {
  EthMock,
  HiveMock,
  keyOf,
  speedUp,
  startMocks,
  travel,
  until,
  wait,
} from './mock'

const DAY = 86_400_000
const ADDRESS = ethers.getAddress('0x' + 'ab'.repeat(20))
const keyFor = (name: string) => new ethers.SigningKey(keyOf(name).key)
const keys = ['op1', 'op2'].map(keyFor)
const [op1, op2] = keys.map((key) => ethers.computeAddress(key))
const hive = new HiveMock(['op1', 'op2'], 2, ['alice'])
const eth = new EthMock()
const signers: [string, string][] = [
  ['op1', op1],
  ['op2', op2],
]
eth.signers = signers
/** Returns the item in the history of the treasury */
const deposit = (amount: string, agoMs = 0) => {
  hive.transfer('alice', amount, `ETH:${ADDRESS.toLowerCase()}`, { agoMs })
  return hive.history.at(-1)![1]
}
// The mock needs the oldest ones first
// Less than an hour is left for the claim
const tooOld = deposit('20.000 HIVE', 29.97 * DAY)
const oldest = deposit('21.000 HIVE', 29.94 * DAY)
const oldAndClaimed = deposit('20.000 HIVE', 8 * DAY)
eth.claims.push({ block: 9000, trxId: oldAndClaimed.trx_id, opInTrx: 0 })
const old = deposit('21.000 HIVE', 7.005 * DAY)
// The contract of HBD was replaced
const claimedBefore = deposit('20.000 HBD', 6 * DAY)
const firstOfNew = deposit('21.000 HBD', 5 * DAY)
config.eth.sepolia.contract.hbdGenesis = firstOfNew.block
speedUp(50)
await startMocks(hive, eth, 'op1')

const { hiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { Wrap } = await import('@/core/Wrap')
const { pendingWraps } = await import('@/core/Wraps')
const { messageList } = await import('@/network/messageList')
const { p2pNetwork } = await import('@/network/P2PNetwork')
const { logger } = await import('@/utils/logger')
const { ETHHIVE, ETHHBD } = addedChainServices
/** The first read of the contract waits until this */
const read = Promise.withResolvers<void>()
const answer = eth.handler
eth.handler = async (method, params) => {
  if (method === 'eth_getLogs') await read.promise
  return answer(method, params)
}
const send = mock.method(p2pNetwork, 'sendMessage')
const warning = mock.method(logger, 'warning')
/** What we sent to all peers about the signatures of a wrap */
const shared = (msgHash: string) =>
  send.mock.calls
    .map(({ arguments: [message] }) => message)
    .filter((m) => m.type === 'WRAP_SIGNATURES' && m.data.msgHash === msgHash)
const ask = mock.method(messageList, 'REQUEST_WRAP_SIGNATURES')
addChainService(hiveService, ETHHIVE)
addChainService(hiveService, ETHHBD)
hiveService.start()

const find = ({ trx_id, op_in_trx }: any) =>
  [...pendingWraps.getAllPendingWraps().values()].find(
    ({ data }) => data.trxId === trx_id && data.opInTrx === op_in_trx
  )
/** Wait until we signed the deposit */
const signed = (item: any) =>
  until('our signature', () => {
    const wrap = find(item)
    return wrap?.signatures.has('op1') && wrap
  })

test('nothing is pending before the claims and the signers are known', async () => {
  await until('the deposits', () => (hiveService as any).accepted.size === 6)
  await wait(200)
  assert.equal(pendingWraps.getAllPendingWraps().size, 0)
  read.resolve()
  await signed(old)
})

test('after a start every deposit is offered until its end, but not if it is claimed', async () => {
  await signed(oldest)
  assert.equal(find(tooOld), undefined)
  assert.equal(find(oldAndClaimed), undefined)
})

test('a new contract only gets the deposits since its first block, and the other one keeps its own', async () => {
  const { data } = await signed(firstOfNew)
  // The user claims on the contract of this token
  assert.equal(data.symbol, 'HBD')
  assert.equal(data.contract, ETHHBD.contractAddress)
  assert.equal(find(claimedBefore), undefined)
  // Older than the new contract
  assert.ok(find(old))
})

test('a deposit is signed with its exact content, and only our signature is shared', async () => {
  const item = deposit('16.002 HIVE', 300_000)
  // The fourth transfer of its transaction
  item.op_in_trx = 3
  const { data, timestamp, msgHash, signatures } = await signed(item)
  // The same for all the operators
  const deadline = Date.parse(item.timestamp + 'Z') / 1000 + 30 * 86_400
  assert.deepEqual(data, {
    chainName: 'ETH',
    symbol: 'HIVE',
    address: ADDRESS,
    amount: 16_002,
    trxId: item.trx_id,
    opInTrx: 3,
    deadline,
    contract: ETHHIVE.contractAddress,
    username: 'alice',
  })
  assert.equal(timestamp, Date.parse(item.timestamp + 'Z'))
  assert.equal(
    msgHash,
    ETHHIVE.hashWrapMsg(ADDRESS, 16_002, item.trx_id, 3, deadline)
  )
  const ours = keys[0].sign(msgHash).serialized
  assert.deepEqual(signatures.list, [ours])
  const message = {
    type: 'WRAP_SIGNATURES',
    data: { msgHash, operators: ['op1'], signatures: [ours] },
    // Otherwise the peers don't repeat it
    private: false,
  }
  assert.deepEqual(shared(msgHash), [message])
})

test('we ask for signatures until there are enough, also after an error', async () => {
  ask.mock.mockImplementationOnce(() => {
    throw new Error('a bug')
  })
  const wrap = await signed(deposit('22.000 HIVE'))
  const { msgHash } = wrap
  const count = () =>
    ask.mock.calls.filter(({ arguments: [hash] }) => hash === msgHash).length
  await until('several requests', () => count() > 2)
  await wrap.addSignature('op2', keys[1].sign(msgHash).serialized)
  assert.equal(wrap.signatures.size, 2)
  const before = count()
  await wait(300)
  assert.equal(count(), before)
})

test('a deposit which fails in every round does not hold up the others', async (t) => {
  const other = deposit('25.000 HIVE')
  const bad = deposit('24.000 HIVE')
  const deadline = Date.parse(bad.timestamp + 'Z') / 1000 + 30 * 86_400
  const badHash = ETHHIVE.hashWrapMsg(ADDRESS, 24_000, bad.trx_id, 0, deadline)
  const real = ETHHIVE.signMsgHash.bind(ETHHIVE)
  const sign = t.mock.method(ETHHIVE, 'signMsgHash', async (hash: string) => {
    if (hash === badHash) throw new Error('a bug')
    return real(hash)
  })
  await until('the error', () => sign.mock.callCount() > 0)
  const { signatures } = await signed(other)
  // Not a new one anymore, so it comes after the bad one, which is newer
  await wait(500)
  signatures.clear()
  await signed(other)
  assert.equal(find(bad)!.signatures.size, 0)
  sign.mock.restore()
  await signed(bad)
})

test('many deposits at once neither block the node nor flood the peers', async () => {
  const sign = mock.method(ETHHIVE, 'signMsgHash')
  const count = () => sign.mock.callCount() + ask.mock.callCount()
  // With 1 there is nothing to ask for, and with 2 we ask again after we signed all
  for (const threshold of [1, 2]) {
    eth.views.multisigThreshold = threshold
    await until('the threshold', () => ETHHIVE.multisigThreshold === threshold)
    let last = count()
    let most = 0
    // Everything between two of these is one block of the process
    const timer = setInterval(() => {
      most = Math.max(most, count() - last)
      last = count()
    })
    // The mock puts each one in a later block, and 200 would be too far in the future
    const items = Array.from({ length: 50 }, () => deposit('10.000 HIVE'))
    await until('all', () => items.every((i) => find(i)?.signatures.size))
    await wait(500)
    clearInterval(timer)
    assert.ok(most < 20, `${most} without a pause`)
  }
  sign.mock.restore()
})

test('a new deposit does not wait behind old ones without enough signatures', async (t) => {
  const START = Math.floor(Date.now() / 1000) * 1000
  const create = (trxId: string) =>
    new Wrap(ETHHIVE, ADDRESS, 10_000, {
      ...{ from: 'alice', to: 'bridge4', memo: '', amount: '10.000 HIVE' },
      ...{ blockNum: 1, trxInBlock: 0, opInTrx: 0, timestamp: START },
      trxId,
    })
  const wraps = ['a', 'b', 'c'].map((id) => create(id))
  const hashes = wraps.map(({ msgHash }) => msgHash)
  // The test above left 100 which wait
  const old = [...pendingWraps.getAllPendingWraps().values()]
    .filter(({ signatures }) => signatures.size < 2)
    .map(({ msgHash }) => msgHash)
    // The newest first
    .reverse()
  // So a round takes much longer than the time until the second request
  const hasMinted = ETHHIVE.hasMinted.bind(ETHHIVE)
  t.mock.method(ETHHIVE, 'hasMinted', async (id: string, op: number) => {
    await wait(10)
    return hasMinted(id, op)
  })
  const asked: string[] = []
  const add = () => wraps.forEach((wrap) => pendingWraps.addWrap(wrap))
  ask.mock.mockImplementation((hash) => {
    // They come at the start of a round
    if (hash === old[0] && asked.length === 0) add()
    if (hash === old[0] || asked.length > 0) asked.push(hash)
  })
  const count = () => asked.filter((hash) => hashes.includes(hash)).length
  await until('the second requests', () => count() === 6)
  ask.mock.restore()
  // The newest first, because the others can be thousands
  assert.deepEqual(asked.slice(1, 4), hashes.toReversed())
  // Again before the end of the round, because the peers can find them after us
  assert.ok(!asked.includes(old.at(-1)!))
})

test('deposits are also signed while the contract is paused', async () => {
  // The contract refuses the claims by itself, and after the pause users can claim at once
  eth.views.paused = true
  await until('the pause', () => ETHHIVE.paused)
  await signed(deposit('23.000 HIVE'))
  eth.views.paused = false
})

test('a new key signs again, and nothing is shared before the contract knows it', async () => {
  const wrap = find(old)!
  const { msgHash, signatures } = wrap
  const [before] = shared(msgHash)
  // The contract still has another key of our operator
  const other = ethers.computeAddress(keyFor('other'))
  eth.signers = [
    ['op1', other],
    ['op2', op2],
  ]
  await until('the other key', () => signatures.size === 0)
  await wrap.addSignature('op2', keys[1].sign(msgHash).serialized)
  await wait(500)
  assert.deepEqual(signatures.operators, ['op2'])
  assert.deepEqual(shared(msgHash), [before])
  eth.signers = signers
  await until('our signature', () => signatures.has('op1'))
  // Not the one of op2, because peers which have it would not repeat the message
  assert.deepEqual(shared(msgHash), [before, before])
})

test('a deposit is offered until an hour before its end', async () => {
  assert.ok(find(old))
  // Hive is down for some weeks
  const real = hive.handler
  hive.handler = () => {
    throw new Error('down')
  }
  await wait(300)
  const late = deposit('26.000 HIVE')
  travel(20 * DAY)
  hive.handler = real
  await signed(late)
  assert.ok(find(old))
  await until('the end of the oldest one', () => !find(oldest))
  travel(10 * DAY - 2 * 3_600_000)
  await until('the end of the old one', () => !find(old))
  assert.ok(find(late))
  // A jump of our own clock deletes nothing
  const reply = hive.handler
  hive.handler = () => {
    throw new Error('down')
  }
  await wait(300)
  travel(90 * DAY)
  await wait(500)
  travel(-90 * DAY)
  hive.handler = reply
  assert.ok(find(late))
  const wrap = find(late)
  travel(1.2 * 3_600_000)
  await until('the end', () => !find(late))
  // It can be in the queue twice
  await (pendingWraps as any).process(wrap)
  // For the refunds. Not for the ones which were expired at the start, because we can't
  // know if they are claimed
  const lines = warning.mock.calls
    .map(({ arguments: [line] }) => String(line))
    .filter((line) => line.includes('we saw no claim yet'))
  const count = ({ trx_id }: any) =>
    lines.filter((line) => line.includes(trx_id)).length
  assert.deepEqual([oldest, old, late].map(count), [1, 1, 1])
  assert.deepEqual([tooOld, oldAndClaimed].map(count), [0, 0])
  const end = new Date(Date.parse(late.timestamp + 'Z') + 30 * DAY)
  assert.deepEqual(
    lines.filter((line) => line.includes(late.trx_id)),
    [
      `Deposit ${
        late.trx_id
      }:0 of 26.000 HIVE from alice to ${ADDRESS} ends at ${end.toISOString()}, and we saw no claim yet. Before you pay it back, check hasMinted after the end, see the README`,
    ]
  )
})

test('a claimed deposit gives no line for a refund, also if it is expired', async (t) => {
  const deposit = { trxId: 'claimed', opInTrx: 0, from: 'alice', timestamp: 0 }
  const wrap = new Wrap(ETHHIVE, ADDRESS, 10_000, deposit as any)
  t.mock.method(ETHHIVE, 'hasMinted', async () => true)
  pendingWraps.getAllPendingWraps().set(wrap.msgHash, wrap)
  await (pendingWraps as any).process(wrap)
  assert.equal(pendingWraps.getWrapByHash(wrap.msgHash), undefined)
  const lines = warning.mock.calls.map(({ arguments: [line] }) => String(line))
  assert.ok(!lines.some((line) => line.includes('Deposit claimed:0')))
})
