import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ethers } from 'ethers'
import { Transaction } from 'hive-tx'
import {
  EthMock,
  highS,
  HiveMock,
  keyOf,
  speedUp,
  startMocks,
  txHash,
  until,
  wait,
} from './mock'

const HALF_N = ethers.N / 2n
const names = Array.from({ length: 8 }, (_, i) => `op${i + 1}`)
const ethKey = (name: string) => new ethers.SigningKey(keyOf(name).key)
const hive = new HiveMock(names, 3, ['alice'])
const eth = new EthMock()
eth.signers = names.map((name) => [name, ethers.computeAddress(ethKey(name))])
speedUp(20)
await startMocks(hive, eth)

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { operators } = await import('@/network/Operators')
const { peers } = await import('@/network/Peers')
const { pendingWraps } = await import('@/core/Wraps')
const { pendingUnwraps } = await import('@/core/Unwraps')
const { addedChainServices } = await import('@/blockchain')
const { proposals } = await import('@/governance/Governance')
const { Proposal } = await import('@/governance/Proposal')
await until('operators', () => operators.size === names.length)

/** Messages sent to the peer */
const sent: any[] = []
const ws: any = {
  readyState: 1,
  close() {},
  terminate() {},
  send: (m: string) => sent.push(JSON.parse(m)),
}
peers.addPeer('peer', ws, '127.0.0.1', 1)
let n = 0
const receive = (type: string, data: any) => {
  const message = {
    type,
    data,
    private: true,
    timestamp: Date.now(),
    hash: `hash${n++}`,
  }
  // The network is not started, so nothing resets the rate limit
  ;(p2pNetwork as any).messagesInLastSecond?.clear()
  ;(p2pNetwork as any).handleRegularMessage(message, 'peer', ws)
}

const addWrap = async (id: string) => {
  const msgHash = ethers.id(id)
  await pendingWraps.addNewWrap(
    'ETH',
    'HIVE',
    addedChainServices.ETHHIVE,
    '0x' + '11'.repeat(20),
    10_000,
    id,
    0,
    'alice',
    msgHash,
    Date.now()
  )
  return msgHash
}
const wrapOf = (msgHash: string) => pendingWraps.getWrapsByHashes([msgHash])[0]
const payout = (memo: string) =>
  new Transaction({
    transaction: {
      expiration: new Date(Date.now() + 80_000_000).toISOString().slice(0, -5),
      extensions: [],
      operations: [
        [
          'transfer',
          { from: 'bridge4', to: 'alice', amount: '1.000 HIVE', memo },
        ],
      ],
      ref_block_num: 1,
      ref_block_prefix: 2,
      signatures: [],
    } as any,
  })

test('F17: a re-encoded Hive signature does not block the payout', async () => {
  const trx = payout('ETH:f17')
  await pendingUnwraps.addUnwrap(txHash('f17'), trx)
  const { digest } = trx.digest()
  for (const name of names.slice(0, 3)) {
    const signature = keyOf(name).sign(digest).customToString()
    // The attacker is first
    receive('HIVE_SIGNATURES', {
      trxHash: txHash('f17'),
      operators: [name],
      signatures: [highS(signature)],
    })
    receive('HIVE_SIGNATURES', {
      trxHash: txHash('f17'),
      operators: [name],
      signatures: [signature],
    })
  }
  await until('the payout', () => hive.payouts.length === 1)
})

test('F17: only signatures the contract accepts are stored and served', async () => {
  const msgHash = await addWrap('f17')
  const forms: ((s: ethers.Signature) => string)[] = [
    (s) => s.serialized,
    (s) => ethers.concat([s.r, s.s, s.v === 27 ? '0x00' : '0x01']),
    (s) => s.compactSerialized,
    (s) => ethers.concat([s.r, s.s, s.v === 27 ? '0x23' : '0x24']),
    (s) =>
      ethers.concat([
        s.r,
        ethers.toBeHex(ethers.N - BigInt(s.s), 32),
        s.v === 27 ? '0x1c' : '0x1b',
      ]),
  ]
  const expected = []
  for (const [i, form] of forms.entries()) {
    const signature = ethKey(names[i]).sign(msgHash)
    expected.push(signature.serialized)
    receive('WRAP_SIGNATURES', {
      chainName: 'ETH',
      msgHash,
      operators: [names[i]],
      signatures: [form(signature)],
    })
  }
  await until(
    'all signatures',
    () => wrapOf(msgHash).signatures.length === forms.length
  )
  assert.deepEqual(wrapOf(msgHash).signatures.sort(), expected.sort())
})

test('N2: an operator cannot block their own removal with a re-encoded vote', async () => {
  const proposal = new Proposal(
    'HIVE',
    'remove-signer',
    Date.now(),
    hive.headBlock - 5,
    'op8',
    0
  )
  await ((proposal as any).build?.() ?? wait(500))
  proposals.set(proposal.proposalKey, proposal)
  for (const name of ['op8', 'op1', 'op2']) {
    const signature = keyOf(name)
      .sign(proposal.trx!.digest().digest)
      .customToString()
    const form = name === 'op8' ? highS(signature) : signature
    receive('GOVERNANCE', {
      proposalKey: proposal.proposalKey,
      operator: name,
      signature: form,
    })
  }
  await until(
    'the removal',
    () => hive.accounts.bridge4.active.account_auths.length === 7
  )
})

test('F4: signatures of unknown operators cost no CPU', async () => {
  const trx = payout('ETH:f4')
  await pendingUnwraps.addUnwrap(txHash('f4'), trx)
  const msgHash = await addWrap('f4')
  const hiveSignature = keyOf('evil').sign(trx.digest().digest).customToString()
  const ethSignature = ethKey('evil').sign(msgHash).serialized
  const start = process.cpuUsage()
  for (let i = 0; i < 20; i++) {
    const unknown = Array.from({ length: 20 }, (_, j) => `evil${j}`)
    receive('HIVE_SIGNATURES', {
      trxHash: txHash('f4'),
      operators: unknown,
      signatures: unknown.map(() => hiveSignature),
    })
    receive('WRAP_SIGNATURES', {
      chainName: 'ETH',
      msgHash,
      operators: unknown,
      signatures: unknown.map(() => ethSignature),
    })
  }
  await wait(500)
  const ms = process.cpuUsage(start).user / 1000
  assert.ok(ms < 300, `${Math.round(ms)} ms of CPU for 800 junk signatures`)
})

test('F5: nothing is kept for unknown items', async () => {
  const timers = () =>
    process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  for (let i = 0; i < 20; i++) {
    const operators = Array(20).fill('op1')
    receive('HIVE_SIGNATURES', {
      trxHash: `unknown${i}`,
      operators,
      signatures: Array(20).fill('00'.repeat(65)),
    })
    receive('WRAP_SIGNATURES', {
      chainName: 'ETH',
      msgHash: `unknown${i}`,
      operators,
      signatures: Array(20).fill('0x'),
    })
    receive('GOVERNANCE', {
      proposalKey: `unknown${i}`,
      operator: 'op1',
      signature: '0x',
    })
  }
  assert.ok(timers() - before < 20, `${timers() - before} timers left behind`)
})

test('F39: one signature per operator and only of current signers', async () => {
  const msgHash = await addWrap('f39')
  const flood = Array.from({ length: 20 }, () => {
    // extraEntropy makes different valid signatures of the same message
    const s = keyOf('op1').sign(ethers.getBytes(msgHash)).customToString()
    return (
      '0x' + s.slice(2) + (parseInt(s.slice(0, 2), 16) - 31 + 27).toString(16)
    )
  })
  assert.equal(new Set(flood).size, 20)
  for (const signature of flood) {
    receive('WRAP_SIGNATURES', {
      chainName: 'ETH',
      msgHash,
      operators: ['op1'],
      signatures: [signature],
    })
  }
  for (const name of ['op2', 'op3']) {
    receive('WRAP_SIGNATURES', {
      chainName: 'ETH',
      msgHash,
      operators: [name],
      signatures: [ethKey(name).sign(msgHash).serialized],
    })
  }
  await wait(300)
  assert.equal(wrapOf(msgHash).signatures.length, 3)
  // op2 is removed from the contract
  eth.signers = eth.signers.filter(([name]) => name !== 'op2')
  await (addedChainServices.ETHHIVE as any).updateSigners()
  await until('the prune', () => wrapOf(msgHash).signatures.length === 2, 8000)
  assert.deepEqual(wrapOf(msgHash).operators, ['op1', 'op3'])
})

test('F40: no reply when there are no signatures', async () => {
  const msgHash = await addWrap('f40')
  await wait(200)
  sent.length = 0
  receive('REQUEST_WRAP_SIGNATURES', { msgHash })
  await wait(100)
  assert.deepEqual(
    sent.filter((m) => m.type === 'WRAP_SIGNATURES'),
    []
  )
})

test('F4: verifying a signature never waits for the RPC', async () => {
  const msgHash = await addWrap('slow')
  // Much later, so nothing remembers a recent reply
  const now = Date.now
  Date.now = () => now() + 3_600_000
  eth.handler = () => new Promise(() => {})
  const { serialized } = ethKey('op1').sign(msgHash)
  const result = await Promise.race([
    pendingWraps.addSignature(msgHash, serialized, 'op1'),
    wait(500),
  ])
  assert.equal(result, 'added')
})
