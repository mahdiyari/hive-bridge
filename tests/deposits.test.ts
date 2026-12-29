import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { ethers } from 'ethers'
import { TransferBody } from '@/types/hive.types'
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
const CHECKSUMMED = ethers.getAddress('0x' + 'ab'.repeat(20))
const crashes = watchRejections()
speedUp(50)
const hive = new HiveMock(['op1', 'op2'], 2, ['alice'])
const base = new BaseMock()
await startMocks(hive, base)

const { HiveService, hiveService: realHiveService } = await import(
  '@/blockchain/hive/HiveService'
)
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { pendingWraps } = await import('@/core/Wraps')
const { Wrap } = await import('@/core/Wrap')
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
  // The mint can't be undone
  const { BASEHIVE, BASEHBD } = addedChainServices
  const badAddresses = [
    CHECKSUMMED.toLowerCase(),
    // One letter is not a capital one
    CHECKSUMMED.slice(0, -1) + CHECKSUMMED.at(-1)!.toLowerCase(),
    CHECKSUMMED.slice(2),
    ethers.getIcapAddress(CHECKSUMMED),
    ethers.ZeroAddress,
    BASEHIVE.contractAddress,
    BASEHBD.contractAddress,
  ]
  for (const address of badAddresses) {
    hive.transfer('alice', '21.000 HIVE', `BASE:${address}`)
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
    [...pendingWraps.wraps.values()].map((w) => w.data.amount + w.data.fee)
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
    ...badAddresses.map(
      (address) =>
        `Ignored of 21.000 HIVE from alice: invalid address "${address}"`
    ),
    'Ignored of 9.999 HIVE from alice: lower than minimum',
  ])
  assert.deepEqual(crashes, [])
})

test('a deposit is offered until its mint is final', async () => {
  const deposit = (amount: string, position = 0) => {
    const agoMs = 3_600_000
    hive.transfer('alice', amount, `BASE:${ADDRESS}`, { agoMs })
    const item = hive.history.at(-1)![1]
    item.op_in_trx = position
    return item.trx_id as string
  }
  const { wraps } = pendingWraps
  const isPending = (trxId: string) =>
    [...wraps.values()].some(({ data }) => data.trxId === trxId)
  const contract = addedChainServices.BASEHBD.contractAddress
  const minted = deposit('50.000 HBD')
  const other = deposit('51.000 HBD', 1)
  base.mints.push({ trxId: minted, opInTrx: 0, contract })
  // Another transfer of the same transaction, and the other token
  base.mints.push({ trxId: other, opInTrx: 0, contract })
  base.mints.push({ trxId: other, opInTrx: 1 })
  const mint = { trxId: other, opInTrx: 1, contract, isFinal: false }
  base.mints.push(mint)
  const hiveService = new HiveService()
  addChainService(hiveService, addedChainServices.BASEHBD)
  hiveService.start()
  // A reorganization can still undo the other mint
  await until('both', () => isPending(minted) && isPending(other))
  // canBeFinal() asks the real one
  realHiveService.knownUntil = Date.now() + 3_600_000
  await until('the final one', () => !isPending(minted))
  await wait(500)
  assert.ok(isPending(other))
  mint.isFinal = true
  await until('the end', () => !isPending(other))
  assert.deepEqual(crashes, [])
})

test('the fee is 0.3%, rounded up to the next 0.001', () => {
  const { BASEHIVE } = addedChainServices
  const feeOf = (value: number) =>
    new Wrap(BASEHIVE, ADDRESS, value, {
      ...{ trxId: 'fee', opInTrx: 0, timestamp: 0 },
    } as TransferBody).data
  for (const [value, fee] of [
    // Exact ones must not get 0.001 more
    [10_000, 30],
    [10_001, 31],
    [11_000, 33],
    [16_001, 49],
    [1_000_000, 3000],
    [500_000_000_001, 1_500_000_001],
  ]) {
    const { amount, fee: found } = feeOf(value)
    assert.deepEqual([found, amount], [fee, value - fee])
  }
})
