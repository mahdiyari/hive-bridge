import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { config } from '@/core/config'
import {
  badGateway,
  EthMock,
  HiveMock,
  keyOf,
  serve,
  startMocks,
  txHash,
  until,
  wait,
} from './mock'

const hive = new HiveMock(['op1', 'op2'], 2, ['alice'])
const eth = new EthMock()
await startMocks(hive, eth)
const CONTRACT = config.eth.sepolia.contract.hive

const { HiveService } = await import('@/blockchain/hive/HiveService')
const { EthereumService } = await import(
  '@/blockchain/ethereum/EthereumService'
)
const { broadcast, buildHiveTransfer, callNode, getAccount } = await import(
  '@/utils/hive.utils'
)

const withEthNodes = (nodes: string[]) => {
  config.eth.sepolia.nodes = nodes
  config.eth.mainnet.nodes = nodes
  const service: any = new EthereumService(CONTRACT, 'HIVE')
  service.lastPolledBlock = eth.finalized - 100
  const seen: string[] = []
  service.onUnwrap((e: any) => void seen.push(e.username))
  return { service, seen }
}
const honestEth = () => serve((m, p) => eth.handler(m, p))
const honestHive = () => serve((m, p) => hive.handler(m, p))

test('F16, N3: two colluding Ethereum nodes cannot forge a burn', async () => {
  const forged = {
    block: eth.finalized - 10,
    tx: txHash('forged'),
    index: 0,
    amount: 10n ** 10n,
    username: 'thief',
  }
  const old = { ...forged, block: eth.finalized - 5000, tx: txHash('old') }
  const evil = await Promise.all(
    [1, 2].map(() =>
      serve((m, p) =>
        m === 'eth_getLogs'
          ? [forged, old].map((b) =>
              eth.log(
                b,
                p[0].address,
                (eth.handler('eth_getBlockByNumber', [b.block]) as any).hash
              )
            )
          : eth.handler(m, p)
      )
    )
  )
  // Honest nodes are slower
  const honest = await Promise.all(
    [1, 2, 3].map(() =>
      serve(async (m, p) => (await wait(20), eth.handler(m, p)))
    )
  )
  config.eth.testing = false
  const { service, seen } = withEthNodes([...evil, ...honest])
  for (let i = 0; i < 25; i++) {
    // ethers caches replies for 250 ms
    await wait(260)
    eth.finalized += 32
    await service.getUnwrapEvents().catch(() => {})
  }
  config.eth.testing = true
  assert.deepEqual(seen, [])
  // Still sees the real ones
  eth.burns = [{ ...forged, block: eth.finalized + 5, username: 'alice' }]
  eth.finalized += 32
  await wait(260)
  await service.getUnwrapEvents()
  await wait(50)
  assert.deepEqual(seen, ['alice'])
})

test('N3: logs outside of the requested range are rejected', async () => {
  const old = {
    block: eth.finalized - 5000,
    tx: txHash('old'),
    index: 0,
    amount: 1n,
    username: 'thief',
  }
  const { service, seen } = withEthNodes([
    await serve((m, p) =>
      m === 'eth_getLogs'
        ? [
            eth.log(
              old,
              p[0].address,
              (eth.handler('eth_getBlockByNumber', [old.block]) as any).hash
            ),
          ]
        : eth.handler(m, p)
    ),
  ])
  await assert.rejects(service.getUnwrapEvents())
  assert.deepEqual(seen, [])
})

test(
  'N1: a node which never answers does not block the others',
  { timeout: 40_000 },
  async () => {
    const hole = http.createServer(() => {}).listen(0, '127.0.0.1')
    await wait(50)
    eth.burns = [
      {
        block: eth.finalized - 3,
        tx: txHash(1),
        index: 0,
        amount: 1n,
        username: 'alice',
      },
    ]
    const { service, seen } = withEthNodes([
      ...(await Promise.all([1, 2, 3].map(honestEth))),
      `http://127.0.0.1:${(hole.address() as AddressInfo).port}`,
    ])
    const start = Date.now()
    await service.getUnwrapEvents()
    await until('the burn', () => seen.length === 1)
    assert.ok(Date.now() - start < 20_000)
    hole.closeAllConnections()
    hole.close()
  }
)

test(
  'F38: a node which failed at first is used again',
  { timeout: 60_000 },
  async () => {
    let down = true
    const nodes = await Promise.all(
      [1, 2, 3].map(() =>
        serve((m, p) => {
          if (down) throw new Error('rate limited')
          return eth.handler(m, p)
        })
      )
    )
    const { service, seen } = withEthNodes(nodes)
    service.POLLING_INTERVAL = 200
    service.start()
    await wait(5000)
    down = false
    await until('the burn', () => seen.length === 1, 30_000)
  }
)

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
    service.onTransfer(
      (t: any) => void (forged += t.from === 'mallory' ? 1 : 0)
    )
    await service.processHistory()
    const account = await getAccount('bridge4')
    forged += account?.active.account_auths[0][0] === 'mallory' ? 1 : 0
  }
  assert.equal(forged, 0)
})

test('F36, F37: the whole history is read once, also near its start', async () => {
  for (const [first, total] of [
    [0, 900],
    [0, 1500],
    [20, 2500],
    [1, 9],
  ]) {
    hive.history = []
    for (let i = 0; i < total; i++) hive.transfer('alice', '1.000 HIVE', 'x')
    hive.history.forEach((item, i) => (item[0] = first + i))
    const service: any = new HiveService()
    const seen: string[] = []
    service.onTransfer((t: any) => void seen.push(t.trxId))
    await service.processHistory()
    await service.processHistory()
    hive.transfer('alice', '2.000 HIVE', 'x')
    await service.processHistory()
    // lastHistoryId starts from 0
    assert.equal(
      new Set(seen).size,
      total + 1 - (first === 0 ? 1 : 0),
      `${total} from ${first}`
    )
    assert.equal(seen.length, new Set(seen).size, 'duplicates')
  }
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
    const trx = await buildHiveTransfer('bridge4', 'a', '1.000 HIVE', 'x', time)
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
  const trx = await buildHiveTransfer('bridge4', 'a', '1.000 HIVE', 'x', time)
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
  // The errors of all of them, because one can be the reason
  config.hive.nodes = [down, down, down].map((node) => `${node}/secret-key`)
  await assert.rejects(broadcast(trx), (e) => {
    assert.match((e as Error).message, /(127.*out of order.*){3}/)
    assert.doesNotMatch(inspect(e, { depth: 9 }), /secret/)
    return true
  })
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
