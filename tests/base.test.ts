import assert from 'node:assert/strict'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { afterEach, mock, test } from 'node:test'
import { ethers } from 'ethers'
import { wrappedHive } from '@/blockchain/base/contract'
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
/** The answer to a call of this function of the contract, from another state */
const callOf = (params: any) =>
  wrappedHive.getFunction(params[0].data.slice(0, 10))!.name
const forged = (() => {
  const other = new BaseMock()
  other.burns = [
    { amount: 10n ** 10n, username: 'thief' },
    { amount: 10n ** 10n, username: 'thief' },
  ]
  return other
})()
const warnings = () =>
  warning.mock.calls.map(({ arguments: args }) => args.join(' '))

afterEach(() => {
  // Also after a failed test, so it can't break the ones after it
  base = createBase()
  config.hive.operator.username = config.hive.operator.activeKey = undefined
  warning.mock.resetCalls()
})

test('one bad node can neither stop, delay, hide nor invent anything', async () => {
  const change =
    (name: string, answer: (real: any) => any): Handler =>
    (method, params) => {
      const real = good(method, params)
      const isIt = method === 'eth_call' && callOf(params) === name
      return isIt || method === name ? answer(real) : real
    }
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
    inventing: (method, params) =>
      method === 'eth_call' && /urn/.test(callOf(params))
        ? forged.handler(method, params)
        : good(method, params),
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
  const evil: Handler = (method, params) =>
    method === 'eth_call' && /urn/.test(callOf(params))
      ? forged.handler(method, params)
      : good(method, params)
  // Honest nodes are slower
  const slow: Handler = async (...args) => {
    await wait(20)
    return good(...args)
  }
  const down: Handler = () => null
  burn('real')
  const { service, seen } = await follow(evil, evil, slow, slow, slow)
  await service.poll()
  assert.deepEqual(seen, ['real'])
  for (const nodes of [
    [good, good, down, down],
    [evil, good, down],
  ]) {
    const { service, seen } = await follow(...nodes)
    await service.poll()
    assert.deepEqual(seen, [])
    assert.equal(service.lastPolledAt, 0)
  }
})

test('only final burns count, and the nodes do not need the same finalized block', async () => {
  // Every node is at another block, and someone burns all the time
  const states = [new BaseMock(), new BaseMock(), new BaseMock()]
  for (const [i, state] of states.entries()) {
    state.signers = base.signers
    state.finalBurns = 10 * (i + 1)
    state.finalizedTime = Math.floor(Date.now() / 1000) - 600 * (i + 1)
  }
  const { service, seen } = await follow(...states.map((s) => s.handler))
  for (let round = 0; round < 5; round++) {
    for (const state of states) {
      state.burns = Array.from({ length: 100 }, (_, n) => ({
        amount: 1n,
        username: `user ${n}`,
      }))
    }
    await service.poll()
    // Two of three nodes have so many
    assert.equal(seen.length, 20 + 7 * round)
    for (const state of states) state.finalBurns += 7
  }
  // Every one once and in order
  assert.deepEqual(
    seen,
    seen.map((_, n) => `user ${n}`)
  )
  assert.ok(service.lastPolledAt > 0)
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
  const old: Handler = (method, params) => {
    if (method === 'eth_call' && callOf(params) === 'getBurns') {
      throw new Error('missing trie node')
    }
    return good(method, params)
  }
  const silent: Handler = (method, params) =>
    method === 'eth_call' && callOf(params) === 'getBurns'
      ? new Promise(() => {})
      : good(method, params)
  burn('alice')
  const { service, seen } = await follow(old, old, silent)
  const start = Date.now()
  await service.poll()
  // The time limit of a call is at least 5 seconds
  assert.ok(Date.now() - start < 4000)
  assert.deepEqual(seen, [])
  assert.match(warnings()[0], /(: missing trie node.*){2}no answer/)
  const unsynced: Handler = (method, params) =>
    method === 'eth_getBlockByNumber' ? null : good(method, params)
  await (await follow(unsynced, unsynced, good)).service.poll()
  assert.match(warnings()[1], /is it synced/)
})

test('nodes of another chain and wrong addresses are found before anything is read', async () => {
  const otherChain: Handler = (method, params) =>
    method === 'eth_call' && callOf(params) === 'DOMAIN_SEPARATOR'
      ? ethers.id('another chain')
      : good(method, params)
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
  const empty: Handler = (method, params) =>
    method === 'eth_call' ? '0x' : good(method, params)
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
    [400, 50],
  ])
  burn('new')
  await service.poll()
  assert.deepEqual(seen, names())
  assert.deepEqual(base.pages.at(-1), [450, 1])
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

test('a node which shows less burns than it counts can not make us skip some', async () => {
  for (let i = 0; i < 300; i++) burn(`user ${i}`)
  let limit = 10
  const node: Handler = (method, params) => {
    if (method === 'eth_call' && callOf(params) === 'getBurns') {
      const args = wrappedHive.decodeFunctionData('getBurns', params[0].data)
      const real = good(method, params)
      if (args[1] === 1n) return real
      const [burns] = wrappedHive.decodeFunctionResult('getBurns', real)
      const less = [...burns].slice(0, limit)
      return wrappedHive.encodeFunctionResult('getBurns', [less])
    }
    return good(method, params)
  }
  const { service, seen } = await follow(node, node, node)
  await service.poll()
  assert.equal(seen.length, 300)
  // Not asked again without an end
  limit = 0
  burn('user 300')
  burn('user 301')
  await service.poll()
  assert.match(warnings()[0], /count more burns than they show/)
  assert.equal(seen.length, 300)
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
  base.finalizedTime = now - 35 * 60
  await service.poll()
  assert.deepEqual(warnings(), [])
  assert.ok(service.lastPolledAt > 0)
  // Also right after a start, when we never saw a newer one
  base.finalizedTime = now - 45 * 60
  const late = await follow(good, good, good)
  await late.service.poll()
  assert.equal(late.service.lastPolledAt, 0)
  assert.match(warnings()[0], /newest finalized block is from 2/)
  // What is final stays final
  assert.deepEqual([seen, late.seen], [['alice'], ['alice']])
  // One node with a recent block is not enough, whatever it says about the time
  const fresh: Handler = (method, params) =>
    method === 'eth_getBlockByNumber'
      ? { timestamp: ethers.toQuantity(now) }
      : good(method, params)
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

test('a pause in the middle of a long read is noticed after the page', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (let i = 0; i < 600; i++) burn(`user ${i}`)
  let reads = 0
  const node: Handler = (method, params) => {
    const answer = good(method, params)
    if (method === 'eth_call' && callOf(params) === 'paused') reads++
    if (base.pages.at(-1)?.join() === '200,200') {
      now += 61_000
      base.views.paused = true
    }
    return answer
  }
  const { service } = await follow(node)
  const states: unknown[] = []
  service.onUnwrap(() => void states.push(service.paused))
  await service.poll()
  assert.deepEqual(
    [states[0], states[399], states[400], states.length],
    [false, false, true, 600]
  )
  // At the start and after a minute, not after each page
  assert.equal(reads, 2)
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
  const lying = (method: string, params: any) =>
    method === 'eth_call' && callOf(params) === 'hasMinted'
      ? ethers.toBeHex(1, 32)
      : good(method, params)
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
  const [burns] = wrappedHive.decodeFunctionResult('getBurns', page)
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
  assert.equal(
    selectors.sort().join(),
    '0x3644e515,0x44dd8426,0x524773ce,0x5c975abb,0x8c75ec80,0xb846e0f4,0xd42f2f35,0xd9c8f9ab,0xda1a626e'
  )
})
