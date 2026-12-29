import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  badGateway,
  BaseMock,
  HiveMock,
  speedUp,
  startMocks,
  until,
  wait,
  watchRejections,
} from './mock'

const crashes = watchRejections()
speedUp(50)
const hive = new HiveMock(['op1', 'op2'], 2, ['alice', 'victim'])
const base = new BaseMock()
await startMocks(hive, base)

const DAY = 24 * 3_600_000
const { hiveService } = await import('@/blockchain/hive/HiveService')
const { addedChainServices } = await import('@/blockchain')
const { addChainService } = await import('@/core/addChainService')
const { Burn } = await import('@/core/Unwrap')
const { pendingUnwraps } = await import('@/core/Unwraps')

const burn = (username: string | null) =>
  base.burns.push({ amount: 5000n, username })
const recipients = () =>
  [...pendingUnwraps.burns.values()]
    .filter(({ payout }) => payout)
    .map(({ payout }) => (payout!.trx.transaction as any).operations[0][1].to)
    .sort()

test('bad burns and RPC errors neither stop polling nor lose other burns', async () => {
  burn(null)
  burn('x'.repeat(512))
  burn('nobody-here')
  burn('@alice')
  burn('victim')
  burn('Alice')
  // The first poll of the contract fails, with the second try of its four questions
  const realBase = base.handler
  let baseFailures = 24
  base.handler = (method, params) => {
    if (baseFailures-- > 0) throw badGateway
    return realBase(method, params)
  }
  // The first calls of each kind fail in every node
  const real = hive.handler
  const failures: Record<string, number> = {
    get_accounts: 6,
    get_block_header: 3,
  }
  hive.handler = (method, params) => {
    const name = method.split('.')[1]
    if (failures[name]-- > 0)
      throw name === 'get_block_header'
        ? new Error('Internal Error')
        : badGateway
    return real(method, params)
  }
  addChainService(hiveService, addedChainServices.BASEHIVE)
  hiveService.start()
  await until('both valid burns', () => recipients().length === 2, 20_000)
  assert.deepEqual(recipients(), ['alice', 'victim'])

  // Polling goes on
  burn('alice')
  await until('a later burn', () => recipients().length === 3)
  await wait(200)
  assert.deepEqual(crashes, [])
})

test('a burn from before the known payouts is not in the list', () => {
  const add = (days: number) => {
    const burn = new Burn(addedChainServices.BASEHIVE, {
      blockTime: Math.floor((Date.now() - days * DAY) / 1000),
      index: days,
      messenger: '0x',
      amount: 5000n,
      username: 'alice',
    })
    pendingUnwraps.addBurn(burn)
    return pendingUnwraps.burns.has(burn.id)
  }
  assert.equal(add(29.9), true)
  // It can be paid, and then "pay by hand" would be wrong
  assert.equal(add(30.1), false)
})
