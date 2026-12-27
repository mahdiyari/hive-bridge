import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { ethers } from 'ethers'
import {
  EthMock,
  HiveMock,
  keyOf,
  speedUp,
  startMocks,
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
eth.signers = [
  ['op1', op1],
  ['op2', op2],
]
/** Returns the item in the history of the treasury */
const deposit = (amount: string, agoMs = 0) => {
  hive.transfer('alice', amount, `ETH:${ADDRESS.toLowerCase()}`, { agoMs })
  return hive.history.at(-1)![1]
}
// The mock needs the oldest ones first
const tooOld = deposit('20.000 HIVE', 7.01 * DAY)
const old = deposit('21.000 HIVE', 6.99 * DAY)
speedUp(50)
await startMocks(hive, eth, 'op1')

const { hiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { pendingWraps } = await import('@/core/Wraps')
const { messageList } = await import('@/network/messageList')
const { ETHHIVE } = addedChainServices
/** The first read of the contract waits until this */
const read = Promise.withResolvers<void>()
const answer = eth.handler
eth.handler = async (method, params) => {
  if (method === 'eth_getLogs') await read.promise
  return answer(method, params)
}
const share = mock.method(messageList, 'WRAP_SIGNATURES')
const ask = mock.method(messageList, 'REQUEST_WRAP_SIGNATURES')
addChainService(hiveService, ETHHIVE)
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
  await until('the deposits', () => (hiveService as any).accepted.size === 2)
  await wait(200)
  assert.equal(pendingWraps.getAllPendingWraps().size, 0)
  read.resolve()
  await signed(old)
})

test('a deposit is signed with its exact content, and only our signature is shared', async () => {
  const item = deposit('16.002 HIVE', 300_000)
  // The fourth transfer of its transaction
  item.op_in_trx = 3
  const { data, timestamp, msgHash, signatures } = await signed(item)
  assert.deepEqual(data, {
    chainName: 'ETH',
    symbol: 'HIVE',
    address: ADDRESS,
    amount: 16_002,
    trxId: item.trx_id,
    opInTrx: 3,
    contract: ETHHIVE.contractAddress,
    username: 'alice',
  })
  assert.equal(timestamp, Date.parse(item.timestamp + 'Z'))
  assert.equal(msgHash, ETHHIVE.hashWrapMsg(ADDRESS, 16_002, item.trx_id, 3))
  const ours = keys[0].sign(msgHash).serialized
  assert.deepEqual(signatures.list, [ours])
  const shared = share.mock.calls
    .map(({ arguments: args }) => args)
    .filter(([hash]) => hash === msgHash)
    .map(([, { operators, list }, ws]) => [operators, list, ws])
  assert.deepEqual(shared, [[['op1'], [ours], undefined]])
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

test('deposits are also signed while the contract is paused', async () => {
  // The contract refuses the claims by itself, and after the pause users can claim at once
  eth.views.paused = true
  await until('the pause', () => ETHHIVE.paused)
  await signed(deposit('23.000 HIVE'))
  eth.views.paused = false
})

test('a deposit from before the known claims is not offered', () => {
  assert.ok(find(old))
  assert.equal(find(tooOld), undefined)
})
