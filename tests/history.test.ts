import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { config } from '@/core/config'
import {
  badGateway,
  BaseMock,
  HiveMock,
  serve,
  speedUp,
  startMocks,
  travel,
  until,
} from './mock'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const hive = new HiveMock(['op1', 'op2'], 2, ['alice'])
await startMocks(hive, new BaseMock())
speedUp(50)
const { HiveService } = await import('@/blockchain/hive/HiveService')
const { logger } = await import('@/utils/logger')
const warning = mock.method(logger, 'warning')

/** A node which can be wrong, on the same chain as the others */
class Node {
  /** Added to every number except the first one, like the nodes which count delegate_rc */
  offset = 0
  down = false
  /** It has the blocks but not the history of the last hour */
  behind = false
  /** Changes the answers of get_account_history */
  change = (page: any[], _params: any[]): any => page
  calls: string[] = []

  handler = async (method: string, params: any) => {
    const name = method.split('.')[1]
    this.calls.push(name)
    if (this.down) throw badGateway
    if (this.behind && name === 'get_ops_in_block') return []
    if (name !== 'get_account_history') return hive.handler(method, params)
    const [, start, limit] = params
    const history = hive.history
      .filter(
        ([, item]) =>
          !this.behind || Date.parse(item.timestamp + 'Z') < Date.now() - HOUR
      )
      .map(([id, item]) => [id && id + this.offset, item])
    if (start !== -1 && start < limit - 1) throw new Error('args.start')
    if (limit > 1000) throw new Error('args.limit')
    const page = history.filter(([id]) => start === -1 || id <= start)
    return this.change(page.slice(-limit), params)
  }
}

let nodes: Node[]
let service: any
/** Like a restart: nothing is known, and the nodes behave until they are changed */
const start = async (count = 7) => {
  nodes = Array.from({ length: count }, () => new Node())
  config.hive.nodes = await Promise.all(nodes.map((n) => serve(n.handler)))
  return restart()
}
const restart = () => {
  if (service) service.poll = () => {}
  service = new HiveService()
  // Only the tests which use watch() read again by themselves
  service.POLLING_INTERVAL = 1e9
  const seen: string[] = []
  service.onTransfer((t: any) => void seen.push(t.amount))
  return seen
}
const hosts = (from: number, to: number) =>
  config.hive.nodes
    .slice(from, to)
    .map((node) => new URL(node).host)
    .join(', ')
const pollAll = () =>
  Promise.all(service.nodes.map((node: any) => service.poll(node)))
/** Read again and again, like the real one */
const watch = () => {
  service.POLLING_INTERVAL = 5000
  return pollAll()
}

let count = 0
const deposit = (agoMs = 0) => {
  const amount = `${++count}.000 HIVE`
  hive.transfer('alice', amount, 'x', { agoMs })
  return amount
}
const payout = (agoMs = 0) => {
  const memo = `BASE:${++count}`
  hive.transfer('bridge4', '1.000 HIVE', memo, { to: 'alice', agoMs })
  return memo
}
const isoNow = () => new Date(Date.now()).toISOString().slice(0, -5)
const without = (memo: string) => (page: any[]) =>
  page.filter(([, { op }]) => op[1].memo !== memo)
afterEach(() => {
  hive.history.length = 1
})

test('the nodes agree with any numbers and any three of them down', async () => {
  const seen = await start()
  const expected = [deposit(HOUR)]
  await watch()
  for (let i = 0; i < 7; i++) {
    nodes.forEach((node, j) => {
      node.offset = (i + j) % 2 ? 34 : 0
      node.down = [i, (i + 1) % 7, (i + 3) % 7].includes(j)
    })
    expected.push(deposit())
    const memo = payout()
    await until('the payout', () => service.hasPayout(memo))
    await until('the deposit', () => seen.length === expected.length)
    // Another block, because one which was already read never changes
    travel(3000)
  }
  assert.deepEqual(seen, expected)
})

test('the whole history is read once, with pages of any size', async () => {
  for (const total of [9, 10, 11, 1009, 1010, 2500]) {
    hive.history.length = 1
    const expected = Array.from({ length: total }, (_, i) =>
      deposit(24 * HOUR - i * 3000)
    )
    const seen = await start(3)
    // Every node returns less than we ask for
    for (const node of nodes) node.change = (page) => page.slice(-700)
    await pollAll()
    await pollAll()
    assert.deepEqual(seen, expected)
    assert.equal(service.deposits.size, 0)
  }
})

test('one bad node can neither stop, delay, hide nor invent anything', async () => {
  const item = (memo: string, id: number, more = {}) => [
    id,
    {
      op: ['transfer', { from: 'eve', to: 'bridge4', amount: 'fake', memo }],
      block: 598_000_000,
      trx_id: String(Math.random()),
      op_in_trx: 0,
      // Not new Date(), which ignores travel()
      timestamp: isoNow(),
      ...more,
    },
  ]
  let invented = 1e15
  const bad: Record<string, Node['change']> = {
    'bad time': (page) =>
      page.map(([id, h]) => [id, { ...h, timestamp: 'yesterday' }]),
    'no page': () => null,
    'empty page': () => [],
    'the same page forever': () => [item('a', 7), item('b', 8)],
    'endless history': (_, [, first]) => [
      item('old', --invented),
      ...(first === -1 ? [item('new', 1e15)] : last),
    ],
    future: (page) => [
      ...page,
      ...Array.from({ length: 50 }, () =>
        item(`${Math.random()}`, 1e6, { timestamp: '2100-01-01T00:00:00' })
      ),
    ],
    invented: (page) => [...page, item('x', 1e6)],
    'other amounts': (page) =>
      page.map(([id, h]) => [
        id,
        { ...h, op: [h.op[0], { ...h.op[1], amount: '9.000 HIVE' }] },
      ]),
    'only the oldest item': () => hive.history.slice(0, 1),
    'never answers': () => new Promise(() => {}),
  }
  let last: any[] = []
  for (const [name, change] of Object.entries(bad)) {
    const seen = await start()
    const expected = [deposit(30 * 60_000)]
    // Two others are down, so every honest node is needed
    nodes[5].down = nodes[6].down = true
    nodes[3].change = async (page, params) => {
      const answer = await change(page, params)
      last = answer?.slice(0, 1)
      return answer
    }
    watch()
    await until(`${name}: the first deposit`, () => seen.length === 1, 3000)
    expected.push(deposit())
    const memo = payout()
    await until(`${name}: the payout`, () => service.hasPayout(memo), 3000)
    await until(`${name}: the deposit`, () => seen.length === 2, 3000)
    assert.deepEqual(seen, expected, name)
    assert.equal(
      service.isPaid('BASE:no', Date.now() - 2 * MINUTE),
      false,
      name
    )
    // Nothing of it stays in memory
    const early = new Set(service.deposits.keys())
    if (name === 'invented') assert.ok(early.size > 0)
    travel(25 * MINUTE)
    const isGone = () =>
      ![...service.deposits.keys()].some((key) => early.has(key))
    await until(`${name}: nothing left`, isGone, 3000)
    hive.history.length = 1
  }
})

test('"not paid" is only believed from a majority with the whole history', async () => {
  const seen = await start()
  deposit(3 * HOUR)
  const memo = payout(2 * HOUR)
  const time = Date.now() - HOUR / 2
  assert.throws(() => service.isPaid('BASE:no', time), /can't tell/)
  // Three nodes lost it, one is down
  for (const node of nodes.slice(0, 3)) node.change = without(memo)
  nodes[3].down = true
  await watch()
  assert.throws(() => service.isPaid(memo, time), /can't tell/)
  assert.equal(service.isPaid('BASE:no', time), false)
  // The others don't wait for it
  const last = deposit()
  const later = payout()
  await until('the later one', () => service.hasPayout(later))
  assert.throws(() => service.isPaid(memo, time), /can't tell/)
  await until('the last deposit', () => seen.includes(last))
  await pollAll()
  assert.equal(seen.filter((amount) => amount === last).length, 1)
  nodes[3].down = false
  await until('the first one', () => service.hasPayout(memo))
  assert.equal(service.isPaid(memo, time), true)

  // Four nodes have the blocks but not the history
  restart()
  for (const node of nodes) node.change = (page) => page
  for (const node of nodes.slice(0, 4)) node.behind = true
  await watch()
  assert.ok(service.knownUntil < time)
  assert.throws(() => service.isPaid('BASE:no', time), /can't tell/)
  nodes[0].behind = false
  await until('the history', () => service.knownUntil >= time)
  assert.equal(service.isPaid('BASE:no', time), false)
})

test('a late node changes nothing, and nothing piles up', async () => {
  const seen = await start()
  nodes[0].down = nodes[1].down = true
  const expected = Array.from({ length: 1500 }, (_, i) =>
    deposit(3 * HOUR - i * 3000)
  )
  await pollAll()
  nodes[0].down = nodes[1].down = false
  warning.mock.resetCalls()
  await pollAll()
  assert.deepEqual(seen, expected)
  assert.equal(service.deposits.size, 0)
  assert.equal(warning.mock.callCount(), 0)
})

test('a transfer is ignored if most nodes still miss it after 10 minutes', async () => {
  const seen = await start()
  const first = deposit(HOUR)
  const odd = deposit(3 * MINUTE)
  const { trx_id } = hive.history.at(-1)![1]
  for (const node of nodes.slice(3))
    node.change = (page) => page.filter(([, h]) => h.op[1].amount !== odd)
  warning.mock.resetCalls()
  await pollAll()
  // Three of them could have been late, and now they can't correct it
  for (const node of nodes.slice(4)) node.down = true
  travel(15 * MINUTE)
  await pollAll()
  assert.equal(service.deposits.size, 1)
  assert.equal(warning.mock.callCount(), 0)
  for (const node of nodes) node.down = false
  await pollAll()
  assert.equal(service.deposits.size, 0)
  assert.deepEqual(seen, [first])
  const logs = warning.mock.calls.map(({ arguments: args }) => args.join(' '))
  assert.equal(logs.length, 1, logs.join())
  assert.match(logs[0], new RegExp(`Ignored 1 transfers.*${trx_id}.*restart`))
  assert.ok(logs[0].endsWith(hosts(0, 3)))
})

test('a node has one vote for a transfer, and the last one counts', async () => {
  const seen = await start()
  const real = deposit(MINUTE)
  const wrong: Node['change'] = (page) =>
    page.map(([id, h]) => [
      id,
      id ? { ...h, op: [h.op[0], { ...h.op[1], amount: 'wrong' }] } : h,
    ])
  for (const node of nodes.slice(0, 3)) node.change = wrong
  nodes[6].down = true
  await pollAll()
  assert.deepEqual(seen, [])
  for (const node of nodes) node.change = (page) => page
  await pollAll()
  assert.deepEqual(seen, [real])
  nodes[6].down = false
  // Each node shows another amount for a while, but never most of them at once
  for (const node of nodes) {
    node.change = wrong
    await pollAll()
    node.change = (page) => page
    await pollAll()
  }
  // Even then an accepted one is never handled again with other content
  for (const node of nodes.slice(0, 4)) node.change = wrong
  await pollAll()
  assert.deepEqual(seen, [real])
})

test('an accepted transfer never comes back', async () => {
  const seen = await start()
  const real = deposit(HOUR)
  // One node always shows it as a new one, and the others still have it on their page
  nodes[0].change = (page) =>
    page.map(([id, h]) => [id, id ? { ...h, timestamp: isoNow() } : h])
  for (const age of [0, 1, 9]) {
    travel(age * 24 * HOUR)
    await pollAll()
    await pollAll()
    assert.deepEqual(seen, [real])
  }
})

test('only a transfer to the treasury is a deposit', async () => {
  const seen = await start(3)
  hive.transfer('alice', '1.000 HIVE', 'x', { agoMs: HOUR, to: 'bob' })
  const real = deposit(HOUR / 2)
  await pollAll()
  assert.deepEqual(seen, [real])
})

test('a short outage of all nodes does not stop the first read', async () => {
  const total = 5000
  for (let i = 0; i < total; i++) deposit(24 * HOUR - i * 3000)
  const seen = await start()
  for (const node of nodes) {
    let pages = 0
    node.change = (page) => {
      if (pages++ === 3) throw badGateway
      return page
    }
  }
  watch()
  await until('all deposits', () => seen.length === total)
  const numbers = seen.map(parseFloat)
  assert.deepEqual(
    numbers,
    numbers.toSorted((a, b) => a - b)
  )
})

test('an answer which moves to another server during a read is not used', async () => {
  const seen = await start(3)
  const expected = Array.from({ length: 30 }, (_, i) =>
    deposit(HOUR - i * 3000)
  )
  const [node] = nodes
  // The second server counts more operations, so our number means another item there
  node.change = (page, [, first, limit]) => {
    if (first === -1) return page
    return hive.history
      .map(([id, h]) => [id && id + 15, h])
      .filter(([id]) => (id as number) <= first)
      .slice(-limit)
  }
  nodes[1].down = true
  await pollAll()
  assert.match(service.nodes[0].error, /changed/)
  assert.equal(seen.length, 0)
  nodes[1].down = false
  await pollAll()
  assert.deepEqual(seen, expected)
})

test('an odd transfer on half of the nodes costs nothing and is reported', async () => {
  // e.g. some nodes cut a memo, and one of the seven is dead
  const seen = await start()
  const odd = deposit(3 * HOUR)
  for (const node of nodes.slice(0, 3))
    node.change = (page) => page.filter(([, h]) => h.op[1].amount !== odd)
  nodes[6].down = true
  const later = Array.from({ length: 1500 }, (_, i) =>
    deposit(2 * HOUR - i * 3000)
  )
  await pollAll()
  assert.deepEqual(seen, later)
  nodes[0].calls = []
  await pollAll()
  const pages = nodes[0].calls.filter((name) => name === 'get_account_history')
  assert.equal(pages.length, 1)
  assert.equal(service.deposits.size, 1)
  warning.mock.resetCalls()
  service.reportProblems()
  const [log] = warning.mock.calls.map(({ arguments: args }) => args.join(' '))
  assert.match(log, /^1 transfers wait/)
  assert.match(log, new RegExp(`${hosts(6, 7)}: .*502`))
  // The missing node decides
  nodes[6].down = false
  await pollAll()
  assert.deepEqual(seen, [...later, odd])
  warning.mock.resetCalls()
  service.reportProblems()
  assert.equal(warning.mock.callCount(), 0)
})

test('an answer of a late server is read again', async () => {
  // The first server has the blocks, the second one doesn't have the last minutes
  const seen = await start()
  const old = deposit(3 * HOUR)
  const late = deposit(3 * MINUTE)
  const memo = payout(2 * MINUTE)
  for (const node of nodes) node.change = (page) => page.slice(0, -2)
  await pollAll()
  assert.deepEqual(seen, [old])
  for (const node of nodes) node.change = (page) => page
  // More than one page
  const others = Array.from({ length: 12 }, () => deposit(MINUTE))
  await pollAll()
  assert.deepEqual(seen, [old, late, ...others])
  assert.equal(service.hasPayout(memo), true)
})

test('the transfers of a block are handled in their order', async () => {
  // Also when the block is on two pages, and with several in one transaction
  const seen = await start(3)
  deposit(2 * HOUR)
  const [, first] = hive.history.at(-1)!
  first.trx_in_block = 5
  for (let i = 1; i < 15; i++) {
    const item = structuredClone(first)
    item.op[1].amount = `0.0${10 + i} HIVE`
    if (i < 8) item.op_in_trx = i
    else
      Object.assign(item, {
        trx_in_block: 6,
        trx_id: 'ab'.repeat(20),
        op_in_trx: i - 8,
      })
    hive.history.push([hive.history.length, item])
  }
  const ids: [string, number][] = []
  service.onTransfer((t: any) => void ids.push([t.trxId, t.opInTrx]))
  await pollAll()
  assert.deepEqual(
    seen,
    hive.history.slice(1).map(([, h]) => h.op[1].amount)
  )
  assert.deepEqual(
    ids,
    hive.history.slice(1).map(([, h]) => [h.trx_id, h.op_in_trx])
  )
})

test('a node with an endless history is left, but not one with a big history', async () => {
  // The last node starts after the others are done
  const pollInOrder = async () => {
    service.MAX_ALONE = 2000
    for (const node of service.nodes) await service.poll(node)
  }
  for (const from of ['alice', 'bridge4']) {
    warning.mock.resetCalls()
    const big = Array.from({ length: 5000 }, (_, i) =>
      from === 'alice'
        ? deposit(9 * HOUR - i * 3000)
        : payout(9 * HOUR - i * 3000)
    )
    const seen = await start(3)
    // This one hides all of it, so nothing is decided until the last node is done
    nodes[0].change = () => hive.history.slice(0, 1)
    await pollInOrder()
    if (from === 'alice') assert.equal(seen.length, 5000)
    assert.ok(service.nodes.every((node: any) => node.error === ''))
    assert.ok(from === 'alice' || service.isPaid(big[0], 0))

    await start(3)
    // Every page is valid and new, and there is always one before it
    let next = 9e15
    const timestamp = isoNow()
    nodes[2].change = (page, [, start, limit]) => {
      const last = start === -1 ? next : start
      return Array.from({ length: limit }, (_, i) => {
        const id = (next = last - limit + 1 + i)
        const [, item] = structuredClone(page.at(-1)!)
        const body = {
          from,
          to: 'bridge4',
          memo: `BASE:${id}`,
          amount: '1.000 HIVE',
        }
        return [
          id,
          {
            ...item,
            op: ['transfer', body],
            trx_id: `${id}`,
            timestamp,
          },
        ]
      })
    }
    await pollInOrder()
    const { length } = nodes[2].calls
    assert.ok(length < 20, `${length} requests`)
    const lines = warning.mock.calls.map(({ arguments: [line] }) => line)
    assert.deepEqual(lines, [
      `${hosts(
        2,
        3
      )} invents transfers, so we don't read it anymore. Replace it in HIVE_NODES`,
    ])
    // The others go on
    await watch()
    const memo = payout()
    await until('the payout', () => service.hasPayout(memo))
    hive.history.length = 1
  }
})

test('more than half of an even number of nodes must agree', async () => {
  const seen = await start(4)
  const amount = deposit(HOUR)
  const memo = payout(HOUR / 2)
  for (const node of nodes.slice(0, 2)) node.change = (page) => page.slice(0, 1)
  await pollAll()
  assert.deepEqual(seen, [])
  assert.equal(service.hasPayout(memo), false)
  assert.throws(() => service.isPaid(memo, Date.now() - HOUR), /can't tell/)
  nodes[0].change = (page) => page
  await pollAll()
  assert.deepEqual(seen, [amount])
  assert.equal(service.isPaid(memo, Date.now() - HOUR), true)
})

test('a bug in a handler stops neither the node nor the others', async (t) => {
  const seen = await start(3)
  const { mock: error } = t.mock.method(logger, 'error', () => {})
  service.onTransfer(() => {
    throw new Error('a bug')
  })
  service.onTransfer(() => Promise.reject(new Error('a bug')))
  let last = 0
  service.onTransfer(() => void last++)
  const expected = [deposit(HOUR), deposit(HOUR / 2)]
  await pollAll()
  assert.deepEqual([seen, last, error.callCount()], [expected, 2, 4])
})

test('only the treasury can pay a burn', async () => {
  const seen = await start(3)
  const memo = `BASE:${++count}`
  hive.transfer('alice', '1.000 HIVE', memo, { agoMs: HOUR })
  await pollAll()
  assert.deepEqual(seen, ['1.000 HIVE'])
  assert.equal(service.isPaid(memo, Date.now() - HOUR), false)
  assert.equal(service.hasPayout(memo), false)
})

test('transfers which are too old to claim are not deposits', async () => {
  const seen = await start(3)
  // Too old to claim
  deposit(31 * 24 * HOUR)
  const first = deposit(HOUR / 2)
  await pollAll()
  assert.deepEqual(seen, [first])
})

test('a time in the future is not believed', async () => {
  // Otherwise the node has nothing to read until then
  await start(3)
  deposit(HOUR)
  const real = hive.handler
  hive.handler = (method, params) =>
    method.endsWith('get_ops_in_block')
      ? [{ timestamp: '2100-01-01T00:00:00' }]
      : real(method, params)
  await pollAll()
  assert.match(service.nodes[0].error, /future/)
  assert.equal(service.knownUntil, 0)
  hive.handler = real
  await pollAll()
  assert.equal(service.isPaid('BASE:no', Date.now() - HOUR), false)
})

test('"not paid" needs the history of the last minutes', async () => {
  // Someone paid an old burn by hand a minute ago, but the nodes are 10 minutes behind
  await start(3)
  deposit(10 * MINUTE)
  const memo = payout(MINUTE)
  hive.historyLagBlocks = 200
  for (const node of nodes) node.change = (page) => page.slice(0, -1)
  await pollAll()
  assert.throws(() => service.isPaid(memo, Date.now() - 2 * HOUR), /can't tell/)
  hive.historyLagBlocks = 0
  for (const node of nodes) node.change = (page) => page
  await pollAll()
  assert.equal(service.isPaid(memo, Date.now() - 2 * HOUR), true)
  assert.equal(service.isPaid('BASE:no', Date.now() - 2 * HOUR), false)
  // The next attempt just started, so its first minute must be known too
  assert.throws(() => service.isPaid('BASE:no', Date.now()), /can't tell/)
})

test('a payout in the first block after a halt is seen before the next attempt', async () => {
  // Hive compares the expiration with the time of the block before
  await start(3)
  deposit(5 * HOUR)
  const memo = payout(MINUTE / 2)
  // The next attempt started during the halt. The last block before it was 4 hours ago
  const attempt = Date.now() - HOUR
  const real = hive.handler
  hive.handler = (method, params) => {
    const answer = real(method, params)
    if (!method.endsWith('get_ops_in_block')) return answer
    const time = new Date(Date.now() - 4 * HOUR).toISOString().slice(0, -5)
    return [{ ...answer[0], timestamp: time }]
  }
  for (const node of nodes) node.change = (page) => page.slice(0, -1)
  await pollAll()
  assert.throws(() => service.isPaid(memo, attempt), /can't tell/)
  for (const node of nodes) node.change = (page) => page
  await pollAll()
  assert.equal(service.isPaid(memo, attempt), true)
  hive.handler = real
})

test('the payouts are known for as long as a node pays burns after a start', (t) => {
  // Otherwise the README steps for old burns pay some of them twice
  const { general } = config
  const { burnCutoff } = general
  t.after(() => (general.burnCutoff = burnCutoff))
  general.burnCutoff = 40 * 24 * HOUR
  const { payoutsSince } = new HiveService()
  assert.ok(payoutsSince <= Date.now() - general.burnCutoff)
})
