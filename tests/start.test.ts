import assert from 'node:assert/strict'
import https from 'node:https'
import { mock, test } from 'node:test'
import { config } from '@/core/config'
import { logger } from '@/utils/logger'
import {
  addressOf,
  badGateway,
  BaseMock,
  HiveMock,
  speedUp,
  startMocks,
  txHash,
  until,
  wait,
} from './mock'

const PORT = 24681
speedUp(50)
// One signature is enough on both chains, so this node can do everything alone
const hive = new HiveMock(['op1', 'op2'], 1, ['alice'])
const base = new BaseMock()
base.views.multisigThreshold = 1
base.signers = [['op1', addressOf('op1')]]
await startMocks(hive, base, 'op1')
config.general.port = PORT
config.general.host = '127.0.0.1'

const get = (path: string) =>
  new Promise<any>((resolve, reject) => {
    const url = `https://127.0.0.1:${PORT}${path}`
    https
      .get(url, { rejectUnauthorized: false }, async (res) =>
        resolve(JSON.parse((await res.toArray()).join('')))
      )
      .on('error', reject)
  })

test('a node which starts misses nothing from before the start', async () => {
  hive.transfer('alice', '10.000 HIVE', 'BASE:0x' + 'ab'.repeat(20))
  hive.transfer('op1', '0.001 HIVE', 'governance:BASEHIVE:start:pause:null:0')
  const burn = { tx: txHash(1), index: 0, amount: 5000n, username: 'alice' }
  base.burns.push({ block: base.finalized, ...burn })
  // The operators are not known at first
  const real = hive.handler
  let isDown = true
  hive.handler = (method, params) => {
    if (isDown && method.endsWith('get_accounts')) throw badGateway
    return real(method, params)
  }
  const error = mock.method(logger, 'error', () => {})
  const info = mock.method(logger, 'info')
  const start = import('@/core/index')
  await until('a failed update', () => error.mock.callCount() > 0)
  // The operator can see already that something is wrong
  const status = await until('the API', () => get('/status').catch(() => null))
  assert.equal(status.bridge_health, 'UNKNOWN')
  // Not 1, which would look like a treasury with a single owner
  assert.equal((await get('/')).multisig_threshold, null)
  // The payouts and deposits wait, because on mainnet an unsafe treasury must stop them
  await wait(300)
  assert.deepEqual(base.ranges, [])
  isDown = false
  await start
  // The settings are checked before anything else
  const [first] = info.mock.calls
  assert.match(first.arguments.join(' '), /running as operator by: op1$/)

  const signed = async (path: string) => (await get(path))[0]?.signatures
  await until(
    'the deposit',
    async () => (await signed('/pending-hive-wraps'))?.length
  )
  await until('the vote', async () => (await signed('/proposals'))?.op1)
  const memo = `BASE:${burn.tx}:0`
  await until('the payout', () => hive.payouts.length > 0)
  assert.deepEqual(hive.payouts, [['alice', '5.000 HIVE', memo]])
  await until(
    'the health',
    async () => (await get('/')).bridge_health === 'HEALTHY'
  )
})
