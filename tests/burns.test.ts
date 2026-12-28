import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addPayout,
  badGateway,
  EthMock,
  HiveMock,
  speedUp,
  startMocks,
  txHash,
  until,
  wait,
  watchRejections,
} from './mock'

const crashes = watchRejections()
speedUp(50)
const hive = new HiveMock(['op1', 'op2'], 2, ['alice', 'victim'])
const eth = new EthMock()
await startMocks(hive, eth)

const { config } = await import('@/core/config')
const DAY = 24 * 3_600_000
const { hiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { Burn } = await import('@/core/Unwrap')
const { pendingUnwraps } = await import('@/core/Unwraps')

const burn = (n: number, username: string | null, amount = 5000n) => {
  const block = eth.finalized - 50 + n
  eth.burns.push({ block, tx: txHash(n), index: n, amount, username })
}
const recipients = () =>
  [...pendingUnwraps.getAllBurns().values()]
    .filter(({ unwrap }) => unwrap)
    .map(({ unwrap }) => (unwrap!.trx.transaction as any).operations[0][1].to)
    .sort()

test('F3, F12: bad burns and RPC errors neither stop polling nor lose other burns', async () => {
  burn(1, null)
  burn(2, 'x'.repeat(512))
  burn(3, 'nobody-here')
  burn(4, '@alice')
  burn(5, 'victim')
  burn(6, 'Alice')
  // The first calls of each kind fail in every node
  const real = hive.handler
  const failures: Record<string, number> = {
    get_accounts: 6,
    get_block_header: 3,
  }
  hive.handler = (method, params) => {
    const name = method.split('.')[1]
    if (failures[name]-- > 0)
      throw name === 'get_block_header' ? new Error('Internal Error') : badGateway
    return real(method, params)
  }
  addChainService(hiveService, addedChainServices.ETHHIVE)
  hiveService.start()
  await until('both valid burns', () => recipients().length === 2, 20_000)
  assert.deepEqual(recipients(), ['alice', 'victim'])

  // Polling goes on
  eth.finalized += 32
  burn(40, 'alice')
  await until('a later burn', () => recipients().length === 3)
  await wait(200)
  assert.deepEqual(crashes, [])
})

test('a burn which is too old is not paid', async () => {
  const statusOf = async (days: number) => {
    const burn = await addPayout(txHash(days), 'alice')
    ;(burn as any).time = Date.now() - days * DAY
    burn.unwrap = undefined
    await (pendingUnwraps as any).process(burn)
    return burn.status
  }
  assert.match(await statusOf(7.9), /signatures$/)
  assert.match(await statusOf(8.1), /^too old/)
})

test('a burn from before the known payouts is not in the list', () => {
  const add = (days: number) => {
    const burn = new Burn(addedChainServices.ETHHIVE, {
      blockTime: Math.floor((Date.now() - days * DAY) / 1000),
      trx: txHash(days),
      logIndex: 0,
      amount: 5000n,
      username: 'alice',
    })
    pendingUnwraps.addBurn(burn)
    return pendingUnwraps.getAllBurns().has(burn.id)
  }
  assert.equal(add(29.9), true)
  // It can be paid, and then "pay by hand" would be wrong
  assert.equal(add(30.1), false)
})
