import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import {
  BaseMock,
  HiveMock,
  speedUp,
  startMocks,
  until,
  wait,
  watchRejections,
} from './mock'

const ADDRESS = '0x' + '11'.repeat(20)
const crashes = watchRejections()
speedUp(50)
const hive = new HiveMock(['op1', 'op2'], 2, ['alice'])
const base = new BaseMock()
await startMocks(hive, base)

const { HiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { pendingWraps } = await import('@/core/Wraps')
const { logger } = await import('@/utils/logger')

test('no deposit can stop the node or the deposits after it', async () => {
  const warning = mock.method(logger, 'warning')
  // For a contract which was replaced
  const old = hive.transfer('alice', '40.000 HIVE', `BASE:${ADDRESS}`)
  Object.assign(addedChainServices.BASEHIVE, { genesis: old + 1 })
  // Not a whole number after * 1000
  hive.transfer('alice', '16.001 HIVE', `BASE:${ADDRESS}`)
  hive.transfer('alice', '16.100 HIVE', `base: ${ADDRESS} `)
  // Bad memos
  for (const memo of [
    'BASE',
    'BASE:',
    ':',
    '',
    'BASE:0x123',
    `BTC:${ADDRESS}`,
  ]) {
    hive.transfer('alice', '20.000 HIVE', memo)
  }
  // Not a deposit of wHIVE
  hive.transfer('alice', '33.000 HBD', `BASE:${ADDRESS}`)
  // Below the minimum
  hive.transfer('alice', '9.999 HIVE', `BASE:${ADDRESS}`)
  // Not a deposit at all
  hive.transfer('alice', '20.000 HIVE', 'governance:HIVE:vote:pause:null:1')
  hive.transfer('alice', '10.000 HIVE', `BASE:${ADDRESS}`)

  const hiveService = new HiveService()
  addChainService(hiveService, addedChainServices.BASEHIVE)
  hiveService.start()

  const amounts = () =>
    [...pendingWraps.wraps.values()].map((w) => w.data.amount)
  await until('the valid deposits', () => amounts().length === 3)
  await wait(200)
  assert.deepEqual(amounts().sort(), [10000, 16001, 16100])
  // The operators must pay these back
  const ignored = warning.mock.calls
    .map(({ arguments: [message] }) => String(message))
    .filter((message) => message.startsWith('Ignored deposit'))
    .map((message) => message.replace(/deposit \w{40}:0 /, ''))
  warning.mock.restore()
  assert.deepEqual(ignored, [
    'Ignored of 40.000 HIVE from alice: it is from before the genesis of the contract',
    'Ignored of 20.000 HIVE from alice: invalid address ""',
    'Ignored of 20.000 HIVE from alice: invalid address ""',
    'Ignored of 20.000 HIVE from alice: memo without a chain name',
    'Ignored of 20.000 HIVE from alice: memo without a chain name',
    'Ignored of 20.000 HIVE from alice: invalid address "0x123"',
    'Ignored of 20.000 HIVE from alice: memo without a chain name',
    'Ignored of 9.999 HIVE from alice: lower than minimum',
  ])
  assert.deepEqual(crashes, [])
})

test('a claimed deposit is not offered, and disappears after the claim', async () => {
  const deposit = (amount: string) => {
    hive.transfer('alice', amount, `BASE:${ADDRESS}`)
    return hive.history.at(-1)![1].trx_id as string
  }
  const { wraps } = pendingWraps
  const isPending = (trxId: string) =>
    [...wraps.values()].some(({ data }) => data.trxId === trxId)
  const claim = (block: number, trxId: string) => {
    const contract = addedChainServices.BASEHBD.contractAddress
    base.claims.push({ block, trxId, opInTrx: 0, contract })
  }
  const claimed = deposit('50.000 HBD')
  const other = deposit('51.000 HBD')
  claim(base.finalized - 1, claimed)
  const hiveService = new HiveService()
  addChainService(hiveService, addedChainServices.BASEHBD)
  hiveService.start()
  // The claimed one is older, so it was handled before
  await until('the other deposit', () => isPending(other))
  assert.ok(!isPending(claimed))
  claim(base.finalized + 1, other)
  base.finalized++
  await until('the claim', () => !isPending(other))
  assert.deepEqual(crashes, [])
})
