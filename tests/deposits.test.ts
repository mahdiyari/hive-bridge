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
const eth = new EthMock()
await startMocks(hive, eth)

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

test('a claimed deposit is not offered, and disappears after the claim', async () => {
  const deposit = (amount: string) => {
    hive.transfer('alice', amount, `ETH:${ADDRESS}`)
    return hive.history.at(-1)![1].trx_id as string
  }
  const wraps = pendingWraps.getAllPendingWraps()
  const isPending = (trxId: string) =>
    [...wraps.values()].some(({ data }) => data.trxId === trxId)
  const claim = (block: number, trxId: string) => {
    const contract = addedChainServices.ETHHBD.contractAddress
    eth.claims.push({ block, trxId, opInTrx: 0, contract })
  }
  const claimed = deposit('50.000 HBD')
  const other = deposit('51.000 HBD')
  claim(eth.finalized - 1, claimed)
  const hiveService = new HiveService()
  addChainService(hiveService, addedChainServices.ETHHBD)
  hiveService.start()
  // The claimed one is older, so it was handled before
  await until('the other deposit', () => isPending(other))
  assert.ok(!isPending(claimed))
  claim(eth.finalized + 1, other)
  eth.finalized++
  await until('the claim', () => !isPending(other))
  assert.deepEqual(crashes, [])
})
