import assert from 'node:assert/strict'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { afterEach, mock, test } from 'node:test'
import { ethers } from 'ethers'
import { decodeBurn, splitBurns, wrappedHive } from '@/blockchain/base/contract'
import { config } from '@/core/config'
import {
  addressOf,
  badGateway,
  BaseMock,
  Burn as MockBurn,
  HiveMock,
  keyOf,
  serve,
  speedUp,
  startMocks,
  until,
  wait,
} from './mock'

const names = ['op1', 'op2', 'op3']
/** The signers are the operators, so there is nothing to warn about */
const createBase = () => {
  const mock = new BaseMock()
  mock.signers = names.map((name) => [name, addressOf(name)])
  return mock
}
let base = createBase()
await startMocks(new HiveMock(names, 2), base)
// Only one update of the operators, because some tests count the requests
config.network.operators.updateInterval = 1e9
speedUp(50)
const { BaseService } = await import('@/blockchain/base/BaseService')
const { Burn } = await import('@/core/Unwrap')
const { logger } = await import('@/utils/logger')
const { callNode } = await import('@/utils/rpc.utils')
const { startOperators } = await import('@/network/Operators')
await startOperators()
const warning = mock.method(logger, 'warning')

type Handler = BaseMock['handler']
const good: Handler = (method, params) => base.handler(method, params)
/** A service with these nodes, and the names in the burns which it found */
const follow = async (...handlers: Handler[]) => {
  config.base.sepolia.nodes = await Promise.all(handlers.map(serve))
  const service: any = new BaseService(
    config.base.sepolia.contract.hive,
    'HIVE',
    1
  )
  const seen: string[] = []
  service.onUnwrap((burn: any) => void seen.push(burn.username))
  service.POLLING_INTERVAL = 1e9
  return { service, seen }
}
const burn = (username: string | null, more: Partial<MockBurn> = {}) =>
  base.burns.push({ amount: 1n, username, ...more })
/** The function of the contract in a call */
const callOf = (params: any) =>
  wrappedHive.getFunction(params[0].data.slice(0, 10))!.name
/** A good node with another answer to this method or function of the contract */
const change =
  (name: string, answer: (real: any) => any): Handler =>
  (method, params) => {
    const real = good(method, params)
    const isIt = method === 'eth_call' && callOf(params) === name
    return isIt || method === name ? answer(real) : real
  }
const forged = new BaseMock()
forged.burns = [
  { amount: 10n ** 10n, username: 'thief' },
  { amount: 10n ** 10n, username: 'thief' },
]
const inventing: Handler = (method, params) =>
  method === 'eth_call' && /urn/.test(callOf(params))
    ? forged.handler(method, params)
    : good(method, params)
const warnings = () =>
  warning.mock.calls.map(({ arguments: args }) => args.join(' '))

afterEach(() => {
  // Also after a failed test, so it can't break the ones after it
  base = createBase()
  config.hive.operator.username = config.hive.operator.activeKey = undefined
  warning.mock.resetCalls()
})

test('one bad node can neither stop, delay, hide nor invent anything', async () => {
  const block = 'eth_getBlockByNumber'
  const bad: Record<string, Handler> = {
    down: () => {
      throw badGateway
    },
    limited: () => {
      throw new Error('rate limited')
    },
    silent: () => new Promise(() => {}),
    empty: () => null,
    'far ahead': change(block, () => ({ timestamp: '0xffffffff' })),
    'far behind': change(block, () => ({ timestamp: '0x5' })),
    'not synced': change(block, () => null),
    'hiding burns': change('burnCount', () => ethers.toBeHex(0, 32)),
    'counting too many': change('burnCount', () => ethers.toBeHex(99, 32)),
    'counting nonsense': change('burnCount', () => '0x' + 'ff'.repeat(32)),
    'an empty list': change('getBurns', () => '0x'),
    'a broken list': change('getBurns', () => '0x' + 'ff'.repeat(99)),
    // Decoding it takes minutes
    'a list which grows': change('getBurns', () => {
      const words = [32, 2000, ...Array(2000).fill(64_000), 1, 1, 1, 128, 1e5]
      const hex = words.map((n) => n.toString(16).padStart(64, '0')).join('')
      return '0x' + hex + '00'.repeat(1e5)
    }),
    inventing,
    'without a contract': change('eth_call', () => '0x'),
  }
  burn('first')
  burn('second')
  for (const [name, handler] of Object.entries(bad)) {
    for (const nodes of [
      [handler, good, good],
      [good, good, handler],
    ]) {
      const { service, seen } = await follow(...nodes)
      const start = Date.now()
      await service.poll()
      assert.deepEqual(seen, ['first', 'second'], name)
      assert.ok(service.lastPolledAt > 0, name)
      assert.equal(service.multisigThreshold, 2, name)
      assert.ok(Date.now() - start < 4000, name)
    }
  }
  assert.deepEqual(warnings(), [])
})

test('only more than half of all the nodes can show us a burn', async () => {
  // Honest nodes are slower
  const slow: Handler = async (...args) => {
    await wait(20)
    return good(...args)
  }
  burn('real')
  const { service, seen } = await follow(inventing, inventing, slow, slow, slow)
  await service.poll()
  assert.deepEqual(seen, ['real'])
  // Two of the three answers are not more than half of all the nodes
  const down = change('getBurns', () => null)
  const few = await follow(inventing, inventing, good, down, down)
  await few.service.poll()
  assert.deepEqual(few.seen, [])
  // Half of the nodes are not enough for an answer
  const half = await follow(good, good, down, down)
  await half.service.poll()
  assert.deepEqual([half.seen, half.service.lastPolledAt], [[], 0])
})

test('a bad node can not hide the burns which a slow one still has to confirm', async () => {
  const hiding = change('getBurns', () =>
    wrappedHive.encodeFunctionResult('getBurns', [[]])
  )
  // Longer than the other questions wait for the last answers
  const slow: Handler = async (method, params) => {
    const isPage = method === 'eth_call' && callOf(params) === 'getBurns'
    if (isPage) await wait(100)
    return good(method, params)
  }
  burn('alice')
  for (const nodes of [
    [hiding, good, slow],
    [hiding, good, good, slow, slow],
  ]) {
    const { service, seen } = await follow(...nodes)
    await service.poll()
    assert.deepEqual(seen, ['alice'])
  }
})

test('only final burns count, and neither a slow node nor a lying one holds them up', async () => {
  const burns = Array.from({ length: 700 }, (_, n) => ({
    amount: 1n,
    username: `user ${n}`,
  }))
  const [fast, middle, slow, liar] = [1, 2, 3, 4].map(createBase)
  for (const node of [fast, middle, slow]) node.burns = burns
  liar.burns = Array(1000).fill({ amount: 1n, username: 'thief' })
  const honest = await follow(fast.handler, middle.handler, slow.handler)
  const lying = await follow(fast.handler, liar.handler, slow.handler)
  // Someone burns before every poll, so the nodes never agree about the last ones. The fast
  // one can be more than a page ahead, at the start and later
  for (const [inSlow, inMiddle, inFast] of [
    [10, 20, 450],
    [450, 455, 690],
    [690, 691, 692],
    [691, 692, 693],
  ]) {
    slow.finalBurns = inSlow
    middle.finalBurns = inMiddle
    fast.finalBurns = inFast
    for (const [{ service, seen }, count] of [
      [honest, inMiddle],
      [lying, inSlow],
    ] as const) {
      service.lastPolledAt = 0
      await service.poll()
      // Every one once and in order
      const expected = burns.slice(0, count).map(({ username }) => username)
      assert.deepEqual(seen, expected)
      assert.ok(service.lastPolledAt > 0)
    }
  }
  assert.deepEqual(warnings(), [])
})

test('a node which never stops sending is cut off', async () => {
  let open = 0
  const server = http.createServer((_req, res) => {
    open++
    const sending = setInterval(() => res.write(' '.repeat(10)), 50)
    res.on('close', () => {
      open--
      clearInterval(sending)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  const node = `http://127.0.0.1:${port}`
  const call = (limit: object) => callNode(node, 'x', [], limit)
  await assert.rejects(call({ timeout: 100 }), /no answer in 0.1 seconds/)
  await assert.rejects(call({ maxContentLength: 500 }), /maxContentLength/)
  // And at once when the others decided
  burn('alice')
  const { service, seen } = await follow(good, good, good)
  config.base.sepolia.nodes.unshift(node)
  await service.poll()
  assert.deepEqual(seen, ['alice'])
  // The time limit of a call is at least 5 seconds
  await until('the end of all its answers', () => open === 0, 4000)
  server.close()
})

test('every token needs a contract and its first block, and the spelling of the address is always the same', () => {
  const { sepolia, mainnet } = config.base
  const { hive } = sepolia.contract
  const create = (address: string, genesis = 1) =>
    new BaseService(address, 'HIVE', genesis)
  assert.throws(() => create('0x0000'), /No contract or genesis for wHIVE/)
  // The memos of the payouts have the address, and Hive has the old ones as exact text
  const service = create(hive.toLowerCase())
  assert.equal(service.contractAddress, hive)
  const event = { index: 7, messenger: '0x', blockTime: 1, amount: 1n }
  const burn = new Burn(service, { ...event, username: 'alice' })
  assert.equal(burn.memo, `BASE:${hive}:7`)
  // Otherwise the node would drop every deposit without a word
  const { hiveGenesis } = mainnet.contract
  assert.throws(
    () => create(hive, hiveGenesis),
    /No contract or genesis for wHIVE/
  )
})

test('without a majority we stop at once and say why', async () => {
  const old = change('getBurns', () => {
    throw new Error('missing trie node')
  })
  const silent = change('getBurns', () => new Promise(() => {}))
  burn('alice')
  const { service, seen } = await follow(old, old, silent)
  const start = Date.now()
  await service.poll()
  // The time limit of a call is at least 5 seconds
  assert.ok(Date.now() - start < 4000)
  assert.deepEqual(seen, [])
  assert.match(
    warnings()[0],
    /burns of wHIVE\. (127\.0\.0\.1:\d+: missing trie node.*){2}/
  )
  const unsynced = change('eth_getBlockByNumber', () => null)
  await (await follow(unsynced, unsynced, good)).service.poll()
  assert.match(warnings()[1], /is it synced/)
})

test('nodes of another chain and wrong addresses are found before anything is read', async () => {
  const otherChain = change('DOMAIN_SEPARATOR', () => ethers.id('another'))
  burn('alice')
  const start = async (node: Handler, symbol = 'HIVE') => {
    const { service, seen } = await follow(node, node, good)
    service.symbol = symbol
    let isReady = false
    service.ready.then(() => (isReady = true))
    await service.poll()
    // The next try must check them again
    await service.poll()
    assert.deepEqual([seen, service.lastPolledAt, isReady], [[], 0, false])
    return warnings().at(-1)!
  }
  const isOther =
    /^.* 0xc27F\w+ is not the contract of wHIVE on the chain 84532$/
  assert.match(await start(otherChain), isOther)
  assert.match(await start(good, 'HBD'), /0xc27F\w+ is not .* of wHBD/)
  const empty = change('eth_call', () => '0x')
  assert.match(await start(empty), /there is no contract at 0xc27F/)
})

test('a contract which is not final yet has no burns and no mints', async () => {
  const node: Handler = (method, params) =>
    method === 'eth_call' && params[1] === 'finalized'
      ? '0x'
      : good(method, params)
  const { service } = await follow(node, node, node)
  await service.poll()
  assert.deepEqual(warnings(), [])
  assert.ok(service.lastPolledAt > 0)
  assert.equal(await service.hasMinted('abc', 0, 'finalized'), false)
})

test('a proposal is compared with the last one about the same subject', async () => {
  const { service } = await follow(good, good, good)
  const signer = ethers.keccak256(ethers.toUtf8Bytes('alice'))
  const text = (hex: string) => '0x' + hex.padEnd(64, '0')
  // The same as in the contract
  const subjects = {
    'add-signer': signer,
    'remove-signer': signer,
    'update-threshold': text('7468726573686f6c64'),
    pause: text('7061757365'),
    unpause: text('7061757365'),
  }
  ;[...new Set(Object.values(subjects))].forEach(
    (subject, i) => (base.views[`lastProposal:${subject}`] = i + 1)
  )
  for (const [method, subject] of Object.entries(subjects)) {
    const last = await service.getLastProposal(method, 'alice')
    assert.equal(last, base.views[`lastProposal:${subject}`] * 1000)
  }
})

test('all the burns are read once, however many there are', async () => {
  for (let i = 0; i < 450; i++) burn(`user ${i}`)
  const { service, seen } = await follow(good)
  await service.poll()
  const names = () => base.burns.map(({ username }) => username)
  assert.deepEqual(seen, names())
  // One to find the start for each page, then the pages
  assert.deepEqual(base.pages, [
    [250, 1],
    [50, 1],
    [0, 1],
    [0, 200],
    [200, 200],
    [400, 200],
  ])
  burn('new')
  await service.poll()
  assert.deepEqual(seen, names())
  assert.deepEqual(base.pages.at(-1), [450, 200])
})

test('an error in the middle neither skips nor repeats a burn', async () => {
  for (let i = 0; i < 450; i++) burn(`user ${i}`)
  let broken = true
  const node: Handler = (method, params) => {
    const answer = good(method, params)
    if (broken && base.pages.at(-1)?.[0] === 200) throw new Error('disk error')
    return answer
  }
  const { service, seen } = await follow(node, node, node)
  await service.poll()
  assert.equal(service.lastPolledAt, 0)
  assert.equal(seen.length, 200)
  // New ones in between
  burn('user 450')
  broken = false
  await service.poll()
  assert.deepEqual(
    seen,
    base.burns.map(({ username }) => username)
  )
})

test('a start reads only the last 30 days and says where it begins', async (t) => {
  const info = t.mock.method(logger, 'info', () => {})
  const now = Math.floor(Date.now() / 1000)
  const DAY = 86_400
  for (let i = 0; i < 1000; i++) burn(`old ${i}`, { time: now - 31 * DAY })
  for (let i = 0; i < 250; i++) burn(`new ${i}`, { time: now - 29 * DAY })
  const { service, seen } = await follow(good)
  // Nobody knows them yet
  assert.equal(service.multisigThreshold, Infinity)
  assert.equal(service.paused, undefined)
  await service.poll()
  // Some old ones are in the first page. pendingUnwraps drops them
  assert.deepEqual(seen.filter((name) => name.startsWith('new')).length, 250)
  assert.equal(base.pages[0][0], 1050)
  assert.ok(Math.min(...base.pages.map(([from]) => from)) >= 800)
  const lines = info.mock.calls.map(({ arguments: args }) => args.join(' '))
  assert.ok(lines.some((line) => line.endsWith('from number 850 on')))
})

test('an outage costs few requests, names the nodes and skips no burn', async () => {
  let down = false
  let requests = 0
  const node: Handler = (method, params) => {
    requests++
    if (down) throw new Error('quota used up')
    return good(method, params)
  }
  const { service, seen } = await follow(node, node, node)
  config.base.sepolia.nodes.forEach((url, i, nodes) => {
    nodes[i] = `${url}/secret-key`
  })
  await service.poll()
  const readAt = service.lastPolledAt
  down = true
  requests = 0
  burn('one')
  burn('two')
  for (let i = 0; i < 10; i++) await service.poll()
  // The four values of the contract, in every poll
  assert.ok(requests <= 120, `${requests} requests`)
  assert.equal(service.lastPolledAt, readAt)
  assert.match(warnings()[0], /HIVE.*(127\.0\.0\.1:\d+: quota used up.*){2}/)
  assert.doesNotMatch(warnings().join(), /secret/)
  down = false
  await service.poll()
  assert.deepEqual(seen, ['one', 'two'])
})

test('blocks which are not finalized anymore are reported', async () => {
  const { service, seen } = await follow(good, good, good)
  burn('alice')
  const now = Math.floor(Date.now() / 1000)
  base.finalizedTime = now - 55 * 60
  await service.poll()
  assert.deepEqual(warnings(), [])
  assert.ok(service.lastPolledAt > 0)
  // Also right after a start, when we never saw a newer one
  base.finalizedTime = now - 65 * 60
  const late = await follow(good, good, good)
  await late.service.poll()
  assert.equal(late.service.lastPolledAt, 0)
  assert.match(warnings()[0], /newest finalized block is from 2/)
  // What is final stays final
  assert.deepEqual([seen, late.seen], [['alice'], ['alice']])
  // One node with a recent block is not enough, whatever it says about the time
  const timestamp = ethers.toQuantity(now)
  const fresh = change('eth_getBlockByNumber', () => ({ timestamp }))
  const { service: third } = await follow(fresh, good, good)
  await third.poll()
  assert.equal(third.lastPolledAt, 0)
})

test('a pause is known before the first burn is handed over', async () => {
  base.views.paused = true
  burn('alice')
  const { service } = await follow(good, good, good)
  const states: unknown[] = []
  service.onUnwrap(() => void states.push(service.paused))
  await service.poll()
  assert.deepEqual(states, [true])
  base.views.paused = false
  await service.poll()
  assert.equal(service.paused, false)
  assert.match(warnings()[0], /wHIVE is paused now/)
  assert.match(warnings()[1], /wHIVE is not paused now/)
})

test('a pause during a long read is known before the next burns are handed over', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (let i = 0; i < 600; i++) burn(`user ${i}`)
  let reads = 0
  let pauseAt = ''
  const node: Handler = (method, params) => {
    const answer = good(method, params)
    if (method === 'eth_call' && callOf(params) === 'paused') reads++
    if (base.pages.at(-1)?.join() === pauseAt) {
      now += 61_000
      base.views.paused = true
      pauseAt = ''
    }
    return answer
  }
  // In the second page, and while a node which starts looks for the first burn
  for (const [page, before] of [
    ['200,200', 200],
    ['200,1', 0],
  ] as const) {
    base.views.paused = false
    base.pages = []
    reads = 0
    pauseAt = page
    const { service } = await follow(node)
    const states: unknown[] = []
    service.onUnwrap(() => void states.push(service.paused))
    await service.poll()
    assert.equal(states.length, 600)
    assert.equal(states.indexOf(true), before)
    // At the start and after a minute, not after each page
    assert.equal(reads, 2)
  }
})

test('an operator whose key does not count is told once', async () => {
  const { service } = await follow(good, good, good)
  const { operator } = config.hive
  operator.username = 'op1'
  operator.activeKey = keyOf('op1').toString()
  await service.poll()
  assert.deepEqual(warnings(), [])
  // The address of another operator is not ours, and neither is an old one
  base.signers = [
    ['op1', addressOf('old')],
    ['op2', addressOf('op1')],
    ['op3', addressOf('op3')],
  ]
  await service.poll()
  await service.poll()
  assert.equal(warnings().length, 1)
  assert.match(warnings()[0], new RegExp(`^op1 .*${addressOf('op1')} is not`))
})

test('a contract which does not fit the operators is told once', async () => {
  const { service } = await follow(good, good, good)
  const all = base.signers
  const poll = async (signers: typeof all, threshold = 2) => {
    base.signers = signers
    base.views.multisigThreshold = threshold
    warning.mock.resetCalls()
    await service.poll()
    return warnings()
  }
  assert.deepEqual(await poll(all), [])
  // Somebody forgot the vote for this contract
  const others = [...all.slice(1), ['eve', addressOf('eve')]] as typeof all
  assert.match(
    (await poll(others)).join(),
    /^The signers of .*wHIVE .* eve, op2, op3, but .* are op1, op2, op3\./
  )
  assert.deepEqual(await poll(others), [])
  assert.deepEqual(await poll(all), [])
  assert.match((await poll(all, 1)).join(), /^1 of 3 signers .* wHIVE/)
  assert.match((await poll(all, 3)).join(), /^3 of 3 signers .* wHIVE/)
})

test('a deposit is minted only if more than half of the nodes say so', async () => {
  const lying = change('hasMinted', () => ethers.toBeHex(1, 32))
  const { service } = await follow(good, good, lying)
  assert.equal(await service.hasMinted('abc', 1, 'finalized'), false)
  base.mints = [{ trxId: 'abc', opInTrx: 1, isFinal: false }]
  assert.equal(await service.hasMinted('abc', 1, 'finalized'), false)
  assert.equal(await service.hasMinted('abc', 1, 'latest'), true)
  assert.equal(await service.hasMinted('abc', 0, 'latest'), false)
  const { service: other } = await follow(good, lying, () => null)
  await assert.rejects(other.hasMinted('abc', 0, 'latest'), /More than half/)
})

test('we read what the compiled contract writes', () => {
  // From WrappedHive.sol on a local chain, because the mock uses our own definitions. The
  // second burn has bytes which are not valid UTF-8
  const page =
    '0x0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000100000000000000000000000000abababababababababababababababababababab000000000000000000000000000000000000000000000000000000006b3426de00000000000000000000000000000000000000000000000000000000000003e800000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000005616c696365000000000000000000000000000000000000000000000000000000000000000000000000000000abababababababababababababababababababab000000000000000000000000000000000000000000000000000000006b3426df00000000000000000000000000000000000000000000000000000000000003e900000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000003ff62630000000000000000000000000000000000000000000000000000000000'
  const burns = splitBurns(page, 200).map(decodeBurn)
  assert.deepEqual(
    burns.map(({ messenger, time, amount, username }: any) => [
      messenger,
      time > 1_700_000_000n,
      amount,
      username,
    ]),
    [
      [ethers.getAddress('0x' + 'ab'.repeat(20)), true, 1000n, '0x616c696365'],
      [ethers.getAddress('0x' + 'ab'.repeat(20)), true, 1001n, '0xff6263'],
    ]
  )
  const selectors: string[] = []
  wrappedHive.forEachFunction(({ selector }) => selectors.push(selector))
  const errors: string[] = []
  wrappedHive.forEachError(({ selector }) => errors.push(selector))
  assert.equal(
    errors.sort().join(),
    '0x80040f8d,0xd93c0665,0xddefae28,0xe246dc63'
  )
  assert.equal(
    selectors.sort().join(),
    '0x3644e515,0x44dd8426,0x524773ce,0x5c975abb,0x8c75ec80,0xb846e0f4,0xd42f2f35,0xd9c8f9ab,0xda1a626e'
  )
})
