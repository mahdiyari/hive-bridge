import assert from 'node:assert/strict'
import { test } from 'node:test'
import { config } from '@/core/config'
import {
  badGateway,
  EthMock,
  HiveMock,
  speedUp,
  startMocks,
  until,
  wait,
} from './mock'

speedUp(300)
const hive = new HiveMock(['op1', 'op2', 'op3'], 2)
await startMocks(hive, new EthMock())
const real = hive.handler
const failing = (method: string, params: any) => {
  if (method.endsWith('get_accounts') && params[0].includes('op3'))
    throw badGateway
  return real(method, params)
}
hive.handler = failing
config.eth.testing = false
const { operators } = await import('@/network/Operators')

const treasury = hive.accounts.bridge4
const safe = {
  weight_threshold: 2,
  account_auths: [
    ['op1', 1],
    ['op2', 1],
  ],
  key_auths: [],
}
treasury.owner = safe
treasury.posting = safe

test('F33: a part of the operators is never used', async () => {
  await wait(1500)
  assert.equal(operators.size, 0)
})

test('F32: mainnet does not run when one key has an authority of the treasury', async () => {
  hive.handler = real
  for (const name of ['owner', 'posting']) {
    treasury[name] = {
      weight_threshold: 1,
      account_auths: [],
      key_auths: [['STM5', 1]],
    }
    await wait(1500)
    assert.equal(operators.size, 0, name)
    treasury[name] = safe
  }
  await until('the operators', () => operators.size === 3)
})
