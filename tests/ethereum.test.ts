import assert from 'node:assert/strict'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { afterEach, mock, test } from 'node:test'
import { ethers } from 'ethers'
import { getContractLogs, wrappedHive } from '@/blockchain/ethereum/contract'
import { config } from '@/core/config'
import {
  badGateway,
  EthMock,
  HiveMock,
  keyOf,
  serve,
  speedUp,
  startMocks,
  txHash,
  until,
  wait,
} from './mock'

const names = ['op1', 'op2', 'op3']
const addressOf = (name: string) =>
  ethers.computeAddress(new ethers.SigningKey(keyOf(name).key))
/** The signers are the operators, so there is nothing to warn about */
const createEth = () => {
  const mock = new EthMock()
  mock.signers = names.map((name) => [name, addressOf(name)])
  return mock
}
let eth = createEth()
await startMocks(new HiveMock(names, 2), eth)
// Only one update of the operators, because some tests count the requests
config.network.operators.updateInterval = 1e9
speedUp(50)
const { EthereumService } = await import(
  '@/blockchain/ethereum/EthereumService'
)
const { logger } = await import('@/utils/logger')
const { callNode } = await import('@/utils/rpc.utils')
const { startOperators } = await import('@/network/Operators')
await startOperators()
const warning = mock.method(logger, 'warning')

type Handler = EthMock['handler']
const good: Handler = (method, params) => eth.handler(method, params)
/** A service with these nodes, and the names in the burns which it found */
const follow = async (...handlers: Handler[]) => {
  config.eth.sepolia.nodes = await Promise.all(handlers.map(serve))
  const service: any = new EthereumService(
    config.eth.sepolia.contract.hive,
    'HIVE',
    1
  )
  const seen: string[] = []
  service.onUnwrap((burn: any) => void seen.push(burn.username))
  service.POLLING_INTERVAL = 1e9
  return { service, seen }
}
const burn = (block: number, username: string | null = `in ${block}`) => {
  const index = eth.burns.length
  eth.burns.push({ block, tx: txHash(index), index, amount: 1n, username })
}
const forged = eth.log({
  block: 9950,
  tx: txHash('forged'),
  index: 0,
  amount: 10n ** 10n,
  username: 'thief',
})
const warnings = () =>
  warning.mock.calls.map(({ arguments: args }) => args.join(' '))

afterEach(() => {
  // Also after a failed test, so it can't break the ones after it
  eth = createEth()
  config.hive.operator.username = config.hive.operator.activeKey = undefined
  warning.mock.resetCalls()
})

test('one bad node can neither stop, delay, hide nor invent anything', async () => {
  const change =
    (name: string, answer: (real: any, params: any) => any): Handler =>
    (method, params) =>
      method === name
        ? answer(good(method, params), params)
        : good(method, params)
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
    'far ahead': change(block, () => ({ number: '0xffffffff' })),
    'far behind': change(block, () => ({ number: '0x5' })),
    'not synced': change(block, () => null),
    hiding: change('eth_getLogs', () => []),
    inventing: change('eth_getLogs', (logs) => [...logs, forged]),
    'changing amounts': change('eth_getLogs', (logs) =>
      logs.map((log: any) => ({ ...log, data: forged.data }))
    ),
    'without a time': change('eth_getLogs', (logs) =>
      logs.map(({ blockTimestamp, ...log }: any) => log)
    ),
    'with other signers': change('eth_call', () => '0x'),
  }
  burn(9900)
  burn(9990)
  for (const [name, handler] of Object.entries(bad)) {
    for (const nodes of [
      [handler, good, good],
      [good, good, handler],
    ]) {
      const { service, seen } = await follow(...nodes)
      const start = Date.now()
      await service.poll()
      assert.deepEqual(seen, ['in 9900', 'in 9990'], name)
      assert.ok(service.lastPolledAt > 0, name)
      assert.equal(service.multisigThreshold, 2, name)
      assert.ok(Date.now() - start < 4000, name)
    }
  }
  assert.deepEqual(warnings(), [])
})

test('only more than half of all the nodes can show us a burn', async () => {
  const evil: Handler = (method, params) =>
    method === 'eth_getLogs' ? [forged] : good(method, params)
  // Honest nodes are slower
  const slow: Handler = async (...args) => {
    await wait(20)
    return good(...args)
  }
  const down: Handler = () => null
  burn(9900)
  const { service, seen } = await follow(evil, evil, slow, slow, slow)
  await service.poll()
  assert.deepEqual(seen, ['in 9900'])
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
  burn(9900)
  const { service, seen } = await follow(good, good, good)
  config.eth.sepolia.nodes.unshift(node)
  await service.poll()
  assert.deepEqual(seen, ['in 9900'])
  // The time limit of a call is at least 5 seconds
  await until('the end of all its answers', () => open === 0, 4000)
  server.close()
})

test('only a single block may take long, because a range is split', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout')
  const node = await serve(good)
  const { hive } = config.eth.sepolia.contract
  const read = (from: number, to: number) =>
    getContractLogs(node, hive, from, to, new AbortController().signal)
  await read(9000, 9001)
  await read(9000, 9000)
  const limits = timeout.mock.calls.map(({ arguments: [ms] }) => ms)
  assert.deepEqual(limits, [5000, 15_000])
})

test('every token needs a contract and its first block', () => {
  const { sepolia, mainnet } = config.eth
  const { hive } = sepolia.contract
  const create = (address: string, genesis = 1) =>
    new EthereumService(address, 'HIVE', genesis)
  assert.throws(() => create('0x0000'), /No contract or genesis for wHIVE/)
  // Otherwise the node would drop every deposit without a word
  const { hiveGenesis } = mainnet.contract
  assert.throws(
    () => create(hive, hiveGenesis),
    /No contract or genesis for wHIVE/
  )
})

test('without a majority we stop at once and say why', async () => {
  // The operators must agree on the time, because the payout has it
  const old: Handler = async (method, params) => {
    const answer = await good(method, params)
    if (method === 'eth_getLogs')
      for (const log of answer) delete log.blockTimestamp
    return answer
  }
  const silent: Handler = (method, params) =>
    method === 'eth_getLogs' ? new Promise(() => {}) : good(method, params)
  burn(9900)
  const { service, seen } = await follow(old, old, silent)
  const start = Date.now()
  await service.poll()
  // The time limit of a call is at least 5 seconds
  assert.ok(Date.now() - start < 4000)
  assert.deepEqual(seen, [])
  assert.match(
    warnings()[0],
    /(: it has no events .* or no blockTimestamp.*){2}no answer/
  )
  const unsynced: Handler = (method, params) =>
    method === 'eth_getBlockByNumber' ? null : good(method, params)
  await (await follow(unsynced, unsynced, good)).service.poll()
  assert.match(warnings()[1], /is it synced/)
})

test('wrong nodes and addresses are found before anything is read', async () => {
  const change =
    (name: string, answer: (params: any) => any): Handler =>
    (method, params) =>
      (method === name && answer(params)) || good(method, params)
  const otherChain = change('eth_call', ([{ to, data }]) => {
    const { selector } = wrappedHive.getFunction('DOMAIN_SEPARATOR')!
    return data === selector && ethers.id(`${to} on another chain`)
  })
  // Nodes which have deleted the old events don't say so
  const pruned = change('eth_getLogs', () => [])
  // Longer than 30 days, otherwise it starts at block 0 and that means not read yet
  eth.finalized = 300_000
  burn(299_900)
  const start = async (node: Handler, symbol = 'HIVE') => {
    const { service, seen } = await follow(node, node, good)
    service.symbol = symbol
    await service.poll()
    // The next try must check them again
    await service.poll()
    assert.deepEqual([seen, service.lastPolledAt], [[], 0])
    return warnings().at(-1)!
  }
  const isOther = /^.* 0xc27F\w+ is not the contract of wHIVE on the chain 11155111$/
  assert.match(await start(otherChain), isOther)
  assert.match(await start(good, 'HBD'), /0xc27F\w+ is not .* of wHBD/)
  const empty = change('eth_call', () => '0x')
  assert.match(await start(empty), /there is no contract at 0xc27F/)
  assert.match(await start(pruned), /no events from 30 days ago/)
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
    (subject, i) => (eth.views[`lastProposal:${subject}`] = i + 1)
  )
  for (const [method, subject] of Object.entries(subjects)) {
    const last = await service.getLastProposal(method, 'alice')
    assert.equal(last, eth.views[`lastProposal:${subject}`] * 1000)
  }
})

test('all the burns are read once, however many there are', async () => {
  // More than the nodes return at once in some blocks, and in one block alone
  eth.maxLogs = 20
  eth.maxRange = 300
  const flood: Record<number, number> = {
    9700: 15,
    9701: 15,
    9702: 21,
    9705: 90,
  }
  for (const [block, count] of Object.entries(flood)) {
    for (let i = 0; i < count; i++) burn(Number(block))
  }
  burn(5000)
  burn(9706)
  burn(9999)
  const { service, seen } = await follow(good, good, good)
  eth.ranges = []
  await service.poll()
  const expected = eth.burns.map(({ username }) => username)
  assert.deepEqual(seen.toSorted(), expected.toSorted())
  assert.ok(service.lastPolledAt > 0)
  // At least 40 per node, because these ones don't allow more than 300 blocks
  assert.ok(eth.ranges.length / 3 < 120, `${eth.ranges.length / 3} requests`)
  // A new block, which is after everything we know
  burn(10_032)
  eth.finalized += 32
  await service.poll()
  assert.deepEqual(seen.slice(expected.length), ['in 10032'])
})

test('an error in the middle neither skips nor repeats a burn', async () => {
  const blocks = [6001, 7000, 7001, 7500, 7501, 9999, 10_000]
  blocks.forEach((block) => burn(block))
  let broken = true
  const node: Handler = (method, params) => {
    if (/Logs|Receipts/.test(method)) {
      const last = Number(params[0].toBlock ?? params[0])
      if (broken && last > 7500) throw new Error('disk error')
    }
    return good(method, params)
  }
  const { service, seen } = await follow(node, node, node)
  await service.poll()
  assert.equal(service.lastPolledAt, 0)
  assert.deepEqual(seen, ['in 6001', 'in 7000', 'in 7001', 'in 7500'])
  broken = false
  await service.poll()
  assert.deepEqual(
    seen,
    blocks.map((block) => `in ${block}`)
  )
})

test('a start reads 30 days and says where it begins', async (t) => {
  const info = t.mock.method(logger, 'info', () => {})
  eth.finalized = 300_000
  // A day has at most 7200 blocks
  const start = 300_000 - 30 * 7200
  burn(start)
  burn(start + 1)
  const { service, seen } = await follow(good, good, good)
  // Nobody knows them yet
  assert.equal(service.multisigThreshold, Infinity)
  assert.equal(service.paused, undefined)
  await service.poll()
  assert.deepEqual(seen, [`in ${start + 1}`])
  const lines = info.mock.calls.map(({ arguments: args }) => args.join(' '))
  assert.ok(lines.some((line) => line.includes(`after block ${start},`)))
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
  config.eth.sepolia.nodes.forEach((url, i, nodes) => {
    nodes[i] = `${url}/secret-key`
  })
  await service.poll()
  const readAt = service.lastPolledAt
  down = true
  requests = 0
  burn(10_001)
  burn(12_000)
  eth.finalized += 3000
  for (let i = 0; i < 10; i++) await service.poll()
  // The three values of the contract, in every poll. The third node is not always asked
  // until the end, because two errors decide
  assert.ok(requests <= 90, `${requests} requests`)
  assert.equal(service.lastPolledAt, readAt)
  assert.match(warnings()[0], /HIVE.*(127\.0\.0\.1:\d+: quota used up.*){2}/)
  assert.doesNotMatch(warnings().join(), /secret/)

  // Only the events
  down = false
  const real = eth.handler
  eth.handler = (method, params) => {
    if (/Logs|Receipts/.test(method)) throw new Error('quota used up')
    return real(method, params)
  }
  requests = 0
  for (let i = 0; i < 10; i++) await service.poll()
  // The four other calls, and up to 12 ranges down to one block with its receipts
  assert.ok(requests / 3 <= 10 * (4 + 12 + 1), `${requests / 3} requests`)
  assert.deepEqual(seen, [])
  eth.handler = real
  await service.poll()
  assert.deepEqual(seen, ['in 10001', 'in 12000'])
})

test('blocks which are not finalized anymore are reported', async () => {
  const { service, seen } = await follow(good, good, good)
  burn(9990)
  // 35 minutes old
  eth.finalizedTime -= 20 * 60
  await service.poll()
  assert.deepEqual(warnings(), [])
  assert.ok(service.lastPolledAt > 0)
  // Also right after a start, when we never saw a newer one
  eth.finalizedTime -= 10 * 60
  const late = await follow(good, good, good)
  await late.service.poll()
  assert.equal(late.service.lastPolledAt, 0)
  assert.match(warnings()[0], /newest finalized block 10000 is from 2/)
  // What is final stays final
  assert.deepEqual([seen, late.seen], [['in 9990'], ['in 9990']])
  assert.equal(await late.service.hasMinted('abc', 0), false)
})

test('a pause is known before the first burn is handed over', async () => {
  eth.views.paused = true
  burn(9900)
  const { service } = await follow(good, good, good)
  const states: unknown[] = []
  service.onUnwrap(() => void states.push(service.paused))
  await service.poll()
  assert.deepEqual(states, [true])
  eth.views.paused = false
  await service.poll()
  assert.equal(service.paused, false)
  assert.match(warnings()[0], /wHIVE is paused now/)
  assert.match(warnings()[1], /wHIVE is not paused now/)
})

test('a pause in the middle of a long read is noticed after the range', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let calls = 0
  const node: Handler = (method, params) => {
    calls += method === 'eth_call' ? 1 : 0
    if (method === 'eth_getLogs' && Number(params[0].fromBlock) === 5001) {
      now += 61_000
      eth.views.paused = true
    }
    return good(method, params)
  }
  burn(4500)
  burn(5500)
  burn(9900)
  const { service } = await follow(node)
  const states: unknown[] = []
  service.onUnwrap(() => void states.push(service.paused))
  await service.poll()
  assert.deepEqual(states, [false, false, true])
  // The domain and three values at the start, and three after a minute, not after each of
  // the 10 ranges
  assert.equal(calls, 7)
})

test('an operator whose key does not count is told once', async () => {
  const { service } = await follow(good, good, good)
  const { operator } = config.hive
  operator.username = 'op1'
  operator.activeKey = keyOf('op1').toString()
  await service.poll()
  assert.deepEqual(warnings(), [])
  // The address of another operator is not ours, and neither is an old one
  eth.signers = [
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
  const all = eth.signers
  const poll = async (signers: typeof all, threshold = 2) => {
    eth.signers = signers
    eth.views.multisigThreshold = threshold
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

test('the claims are read together with the burns', async () => {
  const open = Promise.withResolvers<void>()
  const asked = Promise.withResolvers<void>()
  const node: Handler = async (method, params) => {
    if (method === 'eth_getLogs') {
      asked.resolve()
      await open.promise
    }
    return good(method, params)
  }
  eth.claims = [{ block: 9000, trxId: 'abc', opInTrx: 1 }]
  const { service } = await follow(node, node, node)
  const poll = service.poll()
  let answer: boolean | undefined
  service.hasMinted('abc', 1).then((minted: boolean) => (answer = minted))
  await asked.promise
  // Not "no", because then all the old deposits are signed again after a restart
  assert.equal(answer, undefined)
  open.resolve()
  await poll
  assert.equal(answer, true)
  assert.equal(await service.hasMinted('abc', 0), false)
})

test('we read what the compiled contract writes', () => {
  // From WrappedHive.sol on a local chain, because the mock uses our own definitions
  const user =
    '0x000000000000000000000000f39fd6e51aad88f6f4ce6ab8827279cfffb92266'
  const unwrap = wrappedHive.parseLog({
    topics: [
      '0x08105dfcc65dcc35d61e204c58c8a0a119590d24b2784a5e3dc93160a6adb65e',
      user,
    ],
    data: '0x00000000000000000000000000000000000000000000000000000000000004d200000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000005616c696365000000000000000000000000000000000000000000000000000000',
  })!
  assert.deepEqual([...unwrap.args].slice(1), [1234n, 'alice'])
  const wrap = wrappedHive.parseLog({
    topics: [
      '0xa2fc6f13177b6c7539145ecfa5d9ed9725eaa891d3edcd24121bd67db806f9a3',
      user,
    ],
    data: '0x000000000000000000000000000000000000000000000000000000000000c35000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000002861626162616261626162616261626162616261626162616261626162616261626162616261626162000000000000000000000000000000000000000000000000',
  })!
  const { amount, trxId, opInTrx } = wrap.args
  assert.deepEqual([amount, trxId, opInTrx], [50_000n, 'ab'.repeat(20), 3n])
  const selectors: string[] = []
  wrappedHive.forEachFunction(({ selector }) => selectors.push(selector))
  assert.equal(
    selectors.sort().join(),
    '0x3644e515,0x44dd8426,0x5c975abb,0x8c75ec80,0xd42f2f35'
  )
})
