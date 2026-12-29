import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { ethers } from 'ethers'
import { config } from '@/core/config'
import {
  addressOf,
  baseKeyOf,
  BaseMock,
  HiveMock,
  speedUp,
  startMocks,
  travel,
  until,
  wait,
} from './mock'

const DAY = 86_400_000
const ADDRESS = ethers.getAddress('0x' + 'ab'.repeat(20))
const hive = new HiveMock(['op1', 'op2'], 2, ['alice'])
const base = new BaseMock()
const signers: [string, string][] = [
  ['op1', addressOf('op1')],
  ['op2', addressOf('op2')],
]
base.signers = signers
/** Returns the item in the history of the treasury */
const deposit = (amount: string, agoMs = 0) => {
  hive.transfer('alice', amount, `BASE:${ADDRESS}`, { agoMs })
  return hive.history.at(-1)![1]
}
// The mock needs the oldest ones first
// Less than an hour is left for the mint
const tooOld = deposit('20.000 HIVE', 29.97 * DAY)
const oldest = deposit('21.000 HIVE', 29.94 * DAY)
const oldAndMinted = deposit('20.000 HIVE', 8 * DAY)
base.mints.push({ trxId: oldAndMinted.trx_id, opInTrx: 0 })
const old = deposit('21.000 HIVE', 7.005 * DAY)
// The contract of HBD was replaced
const mintedBefore = deposit('20.000 HBD', 6 * DAY)
const firstOfNew = deposit('21.000 HBD', 5 * DAY)
config.base.sepolia.contract.hbdGenesis = firstOfNew.block
speedUp(50)
await startMocks(hive, base, 'op1')

const { hiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { Wrap } = await import('@/core/Wrap')
const { pendingWraps } = await import('@/core/Wraps')
const { messageList } = await import('@/network/messageList')
const { p2pNetwork } = await import('@/network/P2PNetwork')
const { logger } = await import('@/utils/logger')
const { BASEHIVE, BASEHBD } = addedChainServices
/** The first read of the contract waits until this */
const read = Promise.withResolvers<void>()
const answer = base.handler
base.handler = async (method, params) => {
  if (method === 'eth_call') await read.promise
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
addChainService(hiveService, BASEHIVE)
addChainService(hiveService, BASEHBD)
hiveService.start()

/** The rests get longer until 10 minutes, too long for a test */
setInterval(() => pendingWraps.wraps.forEach((wrap) => (wrap.delay = 0)), 100)

const find = ({ trx_id, op_in_trx }: any) =>
  [...pendingWraps.wraps.values()].find(
    ({ data }) => data.trxId === trx_id && data.opInTrx === op_in_trx
  )
/** Wait until we signed the deposit */
const signed = (item: any) =>
  until('our signature', () => {
    const wrap = find(item)
    return wrap?.signatures.has('op1') && wrap
  })

test('nothing is pending before the signers are known', async () => {
  await until('the deposits', () => (hiveService as any).accepted.size === 6)
  await wait(200)
  assert.equal(pendingWraps.wraps.size, 0)
  read.resolve()
  await signed(old)
})

test('after a start every deposit is offered until its end, but not if it is minted', async () => {
  await signed(oldest)
  await until('the other two', () => !find(tooOld) && !find(oldAndMinted))
})

test('a new contract only gets the deposits since its first block, and the other one keeps its own', async () => {
  const { data } = await signed(firstOfNew)
  assert.equal(data.symbol, 'HBD')
  assert.equal(data.contract, BASEHBD.contractAddress)
  assert.equal(find(mintedBefore), undefined)
  // Older than the new contract
  assert.ok(find(old))
})

test('a deposit is signed with its exact content, and only our signature is shared', async () => {
  const item = deposit('16.002 HIVE', 300_000)
  // The fourth transfer of its transaction
  item.op_in_trx = 3
  const { data, deposit: transfer, msgHash, signatures } = await signed(item)
  // The same for all the operators
  const deadline = Date.parse(item.timestamp + 'Z') / 1000 + 30 * 86_400
  assert.deepEqual(data, {
    chainName: 'BASE',
    symbol: 'HIVE',
    address: ADDRESS,
    // 0.3% is 48.006, and a part of 0.001 counts as a whole one
    amount: 15_953,
    fee: 49,
    trxId: item.trx_id,
    opInTrx: 3,
    deadline,
    contract: BASEHIVE.contractAddress,
    username: 'alice',
  })
  assert.equal(transfer.timestamp, Date.parse(item.timestamp + 'Z'))
  assert.equal(
    msgHash,
    BASEHIVE.hashWrapMsg(ADDRESS, 15_953, item.trx_id, 3, deadline)
  )
  const ours = baseKeyOf('op1').sign(msgHash).serialized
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
  await wrap.addSignature('op2', baseKeyOf('op2').sign(msgHash).serialized)
  assert.equal(wrap.signatures.size, 2)
  const before = count()
  await wait(300)
  assert.equal(count(), before)
})

test('a deposit which fails in every round does not hold up the others', async (t) => {
  const other = deposit('25.000 HIVE')
  const bad = deposit('24.000 HIVE')
  const deadline = Date.parse(bad.timestamp + 'Z') / 1000 + 30 * 86_400
  const badHash = BASEHIVE.hashWrapMsg(ADDRESS, 23_928, bad.trx_id, 0, deadline)
  const real = BASEHIVE.signMsgHash.bind(BASEHIVE)
  const sign = t.mock.method(BASEHIVE, 'signMsgHash', async (hash: string) => {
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
  const sign = mock.method(BASEHIVE, 'signMsgHash')
  const count = () => sign.mock.callCount() + ask.mock.callCount()
  // With 1 there is nothing to ask for, and with 2 we ask again after we signed all
  for (const threshold of [1, 2]) {
    base.views.multisigThreshold = threshold
    await until('the threshold', () => BASEHIVE.multisigThreshold === threshold)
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

/** Add a deposit of this age directly */
const add = (trxId: string, ageMs: number) => {
  const timestamp = Math.floor((Date.now() - ageMs) / 1000) * 1000
  const wrap = new Wrap(BASEHIVE, ADDRESS, 10_000, {
    ...{ from: 'alice', to: 'bridge4', memo: '', amount: '10.000 HIVE' },
    ...{ blockNum: 1, trxInBlock: 0, opInTrx: 0, timestamp },
    trxId,
  })
  pendingWraps.addWrap(wrap)
  return wrap
}

test('a new deposit does not wait behind hundreds of old ones', async () => {
  const asked: string[] = []
  ask.mock.mockImplementation((hash) => asked.push(hash))
  const old = Array.from(
    { length: 200 },
    (_, i) => add(`old ${i}`, DAY).msgHash
  )
  const count = () => old.filter((hash) => asked.includes(hash)).length
  await until('some of them', () => count() > 10)
  const before = count()
  const hashes = ['a', 'b', 'c'].map((id) => add(id, 0).msgHash)
  await until('the new ones', () => hashes.every((h) => asked.includes(h)))
  assert.ok(count() <= before + 2, `${count() - before} old ones before them`)
  // The newest first, because the others can be hundreds
  const order = asked.filter((hash) => hashes.includes(hash)).slice(0, 3)
  assert.deepEqual(order, hashes.toReversed())
  // And nobody is forgotten, however many there are
  await until('all', () => count() === old.length)
  ask.mock.restore()
  pendingWraps.wraps.forEach(({ msgHash }) => {
    if (old.includes(msgHash)) pendingWraps.wraps.delete(msgHash)
  })
})

test('an error keeps the deposit, and the RPC nodes get only some requests per second', async (t) => {
  const wraps = Array.from({ length: 50 }, (_, i) => add(`unlucky ${i}`, DAY))
  const [wrap] = wraps
  const asked: number[] = []
  let isBroken = true
  for (const service of [BASEHIVE, BASEHBD]) {
    t.mock.method(service, 'hasMinted', async () => {
      asked.push(performance.now())
      if (isBroken) throw new Error('rate limited')
      return false
    })
  }
  await until('some errors', () => asked.length > 60)
  assert.ok(pendingWraps.wraps.has(wrap.msgHash))
  // Not signed, because we don't know if it is minted already
  assert.equal(wrap.signatures.size, 0)
  const lines = warning.mock.calls.filter(({ arguments: [, e] }) =>
    String(e).includes('rate limited')
  )
  assert.equal(lines.length, 1)
  isBroken = false
  await until('our signatures', () =>
    wraps.every(({ signatures }) => signatures.has('op1'))
  )
  // By the clock of the timers, which are faster in the tests
  const pauses = asked.slice(1).map((time, i) => time - asked[i])
  const usual = pauses.sort((a, b) => a - b)[Math.floor(pauses.length / 2)]
  assert.ok(usual > 240, `a request every ${usual} ms`)
  wraps.forEach(({ msgHash }) => pendingWraps.wraps.delete(msgHash))
})

test('deposits are also signed while the contract is paused', async () => {
  // The contract refuses the mints by itself, and after the pause they go on at once
  base.views.paused = true
  await until('the pause', () => BASEHIVE.paused)
  await signed(deposit('23.000 HIVE'))
  base.views.paused = false
})

test('a new key signs again, and nothing is shared before the contract knows it', async () => {
  const wrap = find(old)!
  const { msgHash, signatures } = wrap
  const [before] = shared(msgHash)
  // The contract still has another key of our operator
  base.signers = [
    ['op1', addressOf('other')],
    ['op2', addressOf('op2')],
  ]
  await until('the other key', () => signatures.size === 0)
  await wrap.addSignature('op2', baseKeyOf('op2').sign(msgHash).serialized)
  await wait(500)
  assert.deepEqual(signatures.operators, ['op2'])
  assert.deepEqual(shared(msgHash), [before])
  base.signers = signers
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
  travel(1.2 * 3_600_000)
  await until('the end', () => !find(late))
  // For the refunds
  const lines = warning.mock.calls
    .map(({ arguments: [line] }) => String(line))
    .filter((line) => line.includes('we saw no mint yet'))
  const count = ({ trx_id }: any) =>
    lines.filter((line) => line.includes(trx_id)).length
  assert.deepEqual([tooOld, oldest, old, late].map(count), [1, 1, 1, 1])
  assert.equal(count(oldAndMinted), 0)
  const end = new Date(Date.parse(late.timestamp + 'Z') + 30 * DAY)
  assert.deepEqual(
    lines.filter((line) => line.includes(late.trx_id)),
    [
      `Deposit ${
        late.trx_id
      }:0 of 26.000 HIVE from alice to ${ADDRESS} ends at ${end.toISOString()}, and we saw no mint yet. Before you pay it back, check hasMinted after the end, see the README`,
    ]
  )
})

test('a minted deposit gives no line for a refund, also if it is expired', async (t) => {
  const deposit = { trxId: 'minted', opInTrx: 0, from: 'alice', timestamp: 0 }
  const wrap = new Wrap(BASEHIVE, ADDRESS, 10_000, deposit as any)
  t.mock.method(BASEHIVE, 'hasMinted', async () => true)
  pendingWraps.wraps.set(wrap.msgHash, wrap)
  await (pendingWraps as any).process(wrap)
  assert.equal(pendingWraps.wraps.get(wrap.msgHash), undefined)
  const lines = warning.mock.calls.map(({ arguments: [line] }) => String(line))
  assert.ok(!lines.some((line) => line.includes('Deposit minted:0')))
})
