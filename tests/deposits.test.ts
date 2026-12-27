import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EthMock,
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
await startMocks(hive, new EthMock())

const { HiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { pendingWraps } = await import('@/core/Wraps')

test('F1: no deposit can stop the node or the deposits after it', async () => {
  // Not a whole number after * 1000
  hive.transfer('alice', '16.001 HIVE', `ETH:${ADDRESS}`)
  hive.transfer('alice', '16.100 HIVE', `eth: ${ADDRESS} `)
  // Bad memos
  for (const memo of ['ETH', 'ETH:', ':', '', 'ETH:0x123', `BTC:${ADDRESS}`]) {
    hive.transfer('alice', '20.000 HIVE', memo)
  }
  // Not a deposit of wHIVE
  hive.transfer('alice', '33.000 HBD', `ETH:${ADDRESS}`)
  // Below the minimum
  hive.transfer('alice', '9.999 HIVE', `ETH:${ADDRESS}`)
  hive.transfer('alice', '12.345 HIVE', `ETH:${ADDRESS}`)

  const hiveService = new HiveService()
  addChainService(hiveService, addedChainServices.ETHHIVE)
  hiveService.start()

  const amounts = () =>
    [...pendingWraps.getAllPendingWraps().values()].map((w) => w.data.amount)
  await until('the valid deposits', () => amounts().length === 3)
  await wait(200)
  assert.deepEqual(amounts().sort(), [12345, 16001, 16100])
  assert.deepEqual(crashes, [])
})
