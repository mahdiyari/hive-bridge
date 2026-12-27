import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { config } from '@/core/config'
import {
  badGateway,
  EthMock,
  HiveMock,
  keyOf,
  noCredits,
  serve,
  startMocks,
  until,
} from './mock'

const hive = new HiveMock(['op1', 'op2'], 2, ['alice'])
await startMocks(hive, new EthMock())

const { HiveService } = await import('@/blockchain/hive/HiveService')
const { broadcast, buildPayout, getAccount, NoCreditsError } = await import(
  '@/utils/hive.utils'
)
const { callNode } = await import('@/utils/rpc.utils')
const payout = { to: 'a', amount: '1.000 HIVE', memo: 'x' }

const honestHive = () => serve((m, p) => hive.handler(m, p))

test('F16: two colluding Hive nodes cannot forge a deposit or an account', async () => {
  const fake = new HiveMock(['mallory'], 1)
  fake.transfer('mallory', '9000000.000 HIVE', 'ETH:0x' + '11'.repeat(20))
  config.hive.nodes = await Promise.all([
    ...[1, 2].map(() => serve((m, p) => fake.handler(m, p))),
    ...[1, 2, 3, 4, 5].map(honestHive),
  ])
  hive.transfer('alice', '1.000 HIVE', 'hello')
  let forged = 0
  for (let i = 0; i < 30; i++) {
    const service: any = new HiveService()
    let seen = 0
    service.onTransfer((t: any) => {
      seen++
      forged += t.from === 'mallory' ? 1 : 0
    })
    await Promise.all(service.nodes.map((node: any) => service.poll(node)))
    assert.equal(seen, 1)
    const account = await getAccount('bridge4')
    forged += account?.active.account_auths[0][0] === 'mallory' ? 1 : 0
  }
  assert.equal(forged, 0)
})

test('F15: a node which is behind neither changes nor stops the payouts', async () => {
  const stale = new HiveMock(['op1', 'op2'], 2)
  stale.headOffsetMs = -8 * 3_600_000
  let calls = 0
  const staleNode = await serve((m, p) => {
    calls++
    return stale.handler(m, p)
  })
  const healthy = await Promise.all([1, 2, 3, 4].map(honestHive))
  // Every transaction is for another minute, so nothing is cached
  let minute = 10
  const build = async () => {
    const time = new Date(Date.now() - minute++ * 60_000).setSeconds(0, 0)
    const trx = await buildPayout(payout, time)
    assert.equal(trx.transaction!.ref_block_num, (time / 3000) & 0xffff)
  }
  for (let position = 0; position <= healthy.length; position++) {
    const nodes = healthy.toSpliced(position, 0, staleNode)
    config.hive.nodes = nodes
    await build()
  }
  assert.ok(calls > 0)
})

test('accounts are compared by what we use, and errors name the nodes', async () => {
  const down = await serve(() => {
    throw badGateway
  })
  let balance = 0
  // Another balance in every answer, and the fields in another order
  const other = () =>
    serve((method, params) =>
      hive.handler(method, params).map((account: any) => ({
        balance: balance++,
        ...Object.fromEntries(Object.entries(account).reverse()),
      }))
    )
  const good = await Promise.all([other(), other()])
  config.hive.nodes = [...good, down]
  assert.equal((await getAccount('alice'))?.name, 'alice')
  // Not the URL, which can have an API key
  config.hive.nodes = [good[0], down, down].map((node) => `${node}/secret-key`)
  await assert.rejects(getAccount('alice'), (e) => {
    const text = inspect(e, { depth: 9 })
    assert.match(text, new RegExp(`${new URL(down).host}: .*502`))
    assert.doesNotMatch(text, /secret/)
    return true
  })
  await assert.rejects(
    callNode(`${down}/secret-key`, 'x', []),
    (e) => !inspect(e, { depth: 9 }).includes('secret')
  )
})

test('an account is only missing if the nodes know the treasury', async () => {
  let isEmpty = false
  const node = () => serve((m, p) => (isEmpty ? [] : hive.handler(m, p)))
  config.hive.nodes = await Promise.all([node(), node(), node()])
  assert.equal(await getAccount('nobody'), undefined)
  isEmpty = true
  await assert.rejects(getAccount('alice'), /don't know the treasury/)
})

test('a broadcast needs one good node, and a second time is not an error', async () => {
  const good = await honestHive()
  config.hive.nodes = [good]
  hive.accounts.bridge4.active.weight_threshold = 1
  const time = Date.now() - 600_000
  const trx = await buildPayout(payout, time)
  trx.transaction!.signatures = [
    keyOf('op1').sign(trx.digest().digest).customToString(),
  ]
  let calls = 0
  const silent = await serve(() => (calls++, {}))
  const down = await serve(() => {
    throw new Error('out of order')
  })
  config.hive.nodes = [silent, silent, silent, silent]
  await broadcast(trx)
  await until('three nodes', () => calls === 3)
  config.hive.nodes = [down, good, down]
  await broadcast(trx)
  assert.equal(hive.payouts.length, 1)
  await broadcast(trx)
  assert.equal(hive.payouts.length, 1)
  assert.equal(calls, 3)
  // Once, because the log and the API show it for every payout
  config.hive.nodes = [down, down, down].map((node) => `${node}/secret-key`)
  await assert.rejects(broadcast(trx), (e) => {
    assert.match((e as Error).message, /^out of order$/)
    assert.doesNotMatch(inspect(e, { depth: 9 }), /secret/)
    return true
  })
})

test('a silent node does not slow down the search of a block', async () => {
  const silent = await serve(() => new Promise(() => {}))
  config.hive.nodes = [silent, ...(await Promise.all([1, 2].map(honestHive)))]
  const start = Date.now()
  await buildPayout(payout, start - 2 * 3_600_000)
  // It gets 5 seconds for an answer
  assert.ok(Date.now() - start < 4000)
})

test('every node gets a broadcast sooner or later', async () => {
  config.hive.nodes = [await honestHive()]
  const trx = await buildPayout(payout, Date.now() - 600_000)
  const asked = new Set<number>()
  config.hive.nodes = await Promise.all(
    [1, 2, 3, 4, 5, 6].map((n) => serve(() => asked.add(n) && {}))
  )
  // Not a fixed number of tries, because the choice is random
  await until('all of them', async () => {
    await broadcast(trx)
    return asked.size === 6
  })
})

test('only more than half of the asked nodes can tell that the credits are used up', async () => {
  const refuse = (message: string) =>
    serve(() => {
      throw new Error(message)
    })
  const empty = await refuse(noCredits(12))
  // The other form of hived, when many use the chain
  const busy = await refuse(
    'Account: bridge4 has 147700999 RC, needs 147700524 RC with 14770052 flood prevention surcharge. Please wait to transact, power up HIVE or ask your witnesses to increase block size to deal with increased traffic.'
  )
  const poor = await refuse('Account does not have sufficient funds')
  config.hive.nodes = [await honestHive()]
  const trx = await buildPayout(payout, Date.now() - 600_000)
  const errorOf = async (...nodes: string[]) => {
    config.hive.nodes = nodes
    return broadcast(trx).catch((e) => e)
  }
  const error = await errorOf(empty, busy, poor)
  assert.ok(error instanceof NoCreditsError)
  // Only one, because the others can change in every round
  assert.match(error.message, /^Account: bridge4 has [^:]*$/)
  assert.ok((await errorOf(empty)) instanceof NoCreditsError)
  assert.ok(!((await errorOf(empty, poor, poor)) instanceof NoCreditsError))
})

test('F16: a repeated or missing node in .env does not weaken the majority', async () => {
  const read = (HIVE_NODES: string) => {
    const code = `import('@/core/config').then(({ config }) => console.log(config.hive.nodes.length))`
    const env = { ...process.env, HIVE_NODES }
    const args = ['--import', 'tsx', '-e', code]
    return Number(execFileSync(process.execPath, args, { env, stdio: 'pipe' }))
  }
  assert.equal(read('https://a, https://b,https://a,'), 2)
  assert.equal(read('https://a, https://A/,http://a/key'), 1)
  for (const bad of ['a.b/secret-key', 'a.b:443/secret-key']) {
    assert.throws(
      () => read(`https://a,${bad}`),
      ({ stderr }) => /HIVE_NODES/.test(stderr) && !/secret/.test(stderr)
    )
  }
  assert.equal(read(''), 7)
  config.eth.testing = false
  config.hive.nodes = config.hive.nodes.slice(0, 2)
  assert.throws(() => new HiveService())
  config.eth.testing = true
})

test('a node which fails once is asked again', async () => {
  let failures = 1
  const node = await serve(() => {
    if (failures-- > 0) throw badGateway
    return 'fine'
  })
  assert.equal(await callNode(node, 'x', []), 'fine')
})
