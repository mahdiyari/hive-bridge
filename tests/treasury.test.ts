import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { config } from '@/core/config'
import { logger } from '@/utils/logger'
import {
  badGateway,
  EthMock,
  HiveMock,
  publicKeyOf,
  speedUp,
  startMocks,
  until,
  wait,
} from './mock'

/** Members are names with their weight */
const authority = (threshold: number, accounts: object, keys: object = {}) => ({
  weight_threshold: threshold,
  account_auths: Object.entries(accounts),
  key_auths: Object.entries(keys).map(([name, w]) => [publicKeyOf(name), w]),
})
const ALL = { op1: 1, op2: 1, op3: 1 }
const names = Object.keys(ALL)

// The operators are updated every 200 ms
speedUp(300)
const hive = new HiveMock(names, 2)
await startMocks(hive, new EthMock())
config.eth.testing = false
const { bridge4 } = hive.accounts
const reset = () => {
  const safe = authority(2, ALL)
  Object.assign(bridge4, { owner: safe, active: safe, posting: safe })
  for (const name of names) hive.addAccount(name)
}
reset()

const real = hive.handler
hive.handler = (method, params) => {
  if (params[0].includes('op3')) throw badGateway
  return real(method, params)
}
const list = await import('@/network/Operators')
const { operators } = list
const isListed = (...expected: string[]) =>
  [...operators.keys()].join() === expected.join()

afterEach(() => {
  mock.restoreAll()
  hive.handler = real
  reset()
})

/** Wait for new errors of the updates */
const failures = async (count: number) => {
  const error = mock.method(logger, 'error', () => {})
  await until('the errors', () => error.mock.callCount() >= count)
  error.mock.restore()
}

test('a part of the operators is never used', async () => {
  await failures(2)
  assert.ok(isListed())
})

test('mainnet does not start with an unsafe treasury', async () => {
  const oneIsEnough = [
    authority(1, {}, { key: 1 }),
    authority(2, { ...ALL, op1: 2 }),
    authority(0, {}),
  ]
  const unsafe = [
    ...oneIsEnough.flatMap((auth) => [{ owner: auth }, { posting: auth }]),
    { active: authority(1, ALL) },
    // We don't count weights and keys
    { active: authority(4, { op1: 2, op2: 2, op3: 1 }) },
    { active: authority(2, ALL, { key: 1 }) },
  ]
  for (const change of unsafe) {
    reset()
    Object.assign(bridge4, change)
    // The first one can be about the treasury before the change
    await failures(2)
    assert.ok(isListed(), JSON.stringify(change))
  }
  assert.equal(list.operatorsReadAt, 0)
  reset()
  await until('the operators', () => isListed(...names))
  assert.ok(list.operatorsReadAt > 0)
})

test('a running node follows the treasury, also when it is not safe', async () => {
  bridge4.active = authority(3, ALL)
  hive.accounts.op2.active = authority(1, {}, { new: 1 })
  await until('the threshold', () => list.hiveMultisigThreshold === 3)
  assert.equal(operators.get('op2')!.publicKey, publicKeyOf('new'))

  bridge4.active = authority(1, { op1: 1, op2: 1 })
  await until('the removal', () => isListed('op1', 'op2'))
  assert.equal(list.hiveMultisigThreshold, 1)
  // It is reported every time and makes the bridge not healthy
  const readAt = list.operatorsReadAt
  await failures(2)
  assert.equal(list.operatorsReadAt, readAt)
})

test('an operator who is missing in the answer of the nodes is not removed', async () => {
  await until('all', () => isListed(...names))
  hive.handler = (method, params) =>
    params[0].includes('op3') ? [] : real(method, params)
  await failures(2)
  assert.ok(isListed(...names))
})

test('a slow update cannot bring back a removed operator', async () => {
  const requested: string[] = []
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  hive.handler = async (method, params) => {
    requested.push(...params[0])
    if (params[0].includes('op3')) await held
    return real(method, params)
  }
  await until('the request for the keys', () => requested.includes('op3'))
  requested.length = 0
  // Time for three more updates, which must wait for the slow one
  await wait(600)
  assert.ok(!requested.includes('bridge4'))
  answer()
  await until('the next update', () => requested.includes('bridge4'))
})

test('the key of an operator can sign alone and nobody else has it', async () => {
  await until('all', () => isListed(...names))
  const warning = mock.method(logger, 'warning')
  const { op1, op2, op3 } = hive.accounts
  const warned = (name: string) => () =>
    warning.mock.calls.some(({ arguments: [message] }) =>
      message.includes(`operator ${name} must be one key`)
    )
  const readAt = list.operatorsReadAt
  await until('an update', () => list.operatorsReadAt > readAt)
  assert.ok(!names.some((name) => warned(name)()))

  op1.active = authority(2, {}, { weak: 1, strong: 2 })
  op2.active = authority(1, { op3: 1 }, { op2: 1 })
  op3.active = authority(2, {}, { half: 1, other: 1 })
  await until('no op3', () => isListed('op1', 'op2'))
  assert.equal(operators.get('op1')!.publicKey, publicKeyOf('strong'))
  for (const name of names) await until(name, warned(name))

  op1.active = op3.active = authority(1, {}, { same: 1 })
  await until('op3', () => operators.has('op3'))
  warning.mock.resetCalls()
  await until('the warning', warned('op3'))
})
