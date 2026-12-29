import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { config } from '@/core/config'
import { logger } from '@/utils/logger'
import {
  authority,
  badGateway,
  BaseMock,
  HiveMock,
  publicKeyOf,
  startMocks,
  until,
  wait,
} from './mock'

const ALL = { op1: 1, op2: 1, op3: 1 }
const names = Object.keys(ALL)

config.network.operators.updateInterval = 20
const hive = new HiveMock(names, 2)
await startMocks(hive, new BaseMock())
config.base.testing = false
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
list.startOperators()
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
  // Time for many more updates, which must wait for the slow one
  await wait(200)
  assert.ok(!requested.includes('bridge4'))
  answer()
  await until('the next update', () => requested.includes('bridge4'))
})

test('someone who keeps another authority of the treasury is told once', async () => {
  await until('all', () => isListed(...names))
  const warning = mock.method(logger, 'warning')
  const lines = () =>
    warning.mock.calls
      .map(({ arguments: [message] }) => message)
      .filter((message) => message.includes('can still change'))
  const update = async () => {
    const readAt = list.operatorsReadAt
    await until('an update', () => list.operatorsReadAt > readAt)
  }
  await update()
  assert.deepEqual(lines(), [])
  // The vote removed op3 only from the active authority
  bridge4.active = authority(2, { op1: 1, op2: 1 })
  bridge4.posting = authority(2, { ...ALL, old: 1 })
  await until('the warning', () => lines().length > 0)
  assert.match(lines()[0], /^op3, old can still change bridge4/)
  await update()
  await update()
  assert.equal(lines().length, 1)
})

test('a threshold of half the signers or of all is told, but the node goes on', async () => {
  hive.addAccount('op4')
  const warning = mock.method(logger, 'warning')
  for (const threshold of [3, 2, 4]) {
    bridge4.active = authority(threshold, { ...ALL, op4: 1 })
    await until('it', () => list.hiveMultisigThreshold === threshold)
  }
  const lines = warning.mock.calls
    .map(({ arguments: [message] }) => message)
    .filter((message) => message.includes('enough for the treasury'))
  assert.deepEqual(
    lines.map((line) => line.slice(0, 6)),
    ['2 of 4', '4 of 4']
  )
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
