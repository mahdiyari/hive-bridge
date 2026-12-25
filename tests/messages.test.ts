import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EthMock,
  HiveMock,
  startMocks,
  until,
  wait,
  watchRejections,
} from './mock'

const crashes = watchRejections()
const hive = new HiveMock(['op1', 'op2'], 2)
await startMocks(hive, new EthMock())

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { operators } = await import('@/network/Operators')
const { pendingWraps } = await import('@/core/Wraps')
const { addedChainServices } = await import('@/blockchain')
const { proposals } = await import('@/governance/Governance')
const { Proposal } = await import('@/governance/Proposal')

const ws: any = { readyState: 1, close() {}, terminate() {}, send() {} }
let n = 0
const receive = (type: string, data: any) => {
  const message = {
    type,
    data,
    private: true,
    timestamp: Date.now(),
    hash: `hash${n++}`,
  }
  ;(p2pNetwork as any).handleRegularMessage(message, 'peer', ws)
}

test('F2: malformed messages do not stop the node', async () => {
  await until('operators', () => operators.size === 2)
  const msgHash = '0x' + '22'.repeat(32)
  await pendingWraps.addNewWrap(
    'ETH',
    'HIVE',
    addedChainServices.ETHHIVE,
    '0x' + '11'.repeat(20),
    10_000,
    'aa',
    0,
    'alice',
    msgHash,
    Date.now()
  )
  const proposal = new Proposal('ETHHIVE', 'pause', Date.now(), 5, 'null', 0)
  await (proposal as any).build?.()
  proposals.set(proposal.proposalKey, proposal)
  ;(p2pNetwork as any).handlePeerList()

  for (const operator of ['x', 'op1']) {
    for (const signature of [
      '',
      'zz',
      '0x',
      '0x' + 'ff'.repeat(65),
      'ff'.repeat(65),
    ]) {
      receive('WRAP_SIGNATURES', {
        chainName: 'ETH',
        msgHash,
        operators: [operator],
        signatures: [signature],
      })
      receive('GOVERNANCE', {
        proposalKey: proposal.proposalKey,
        operator,
        signature,
      })
    }
  }
  receive('PEER_LIST', { peers: ['%', '', 'bad host', '1.2.3.4:99999'] })
  await wait(2500)
  assert.deepEqual(crashes, [])
  assert.equal(proposal.signatures.size, 0)
  assert.equal(pendingWraps.getWrapsByHashes([msgHash])[0].signatures.length, 0)
})
