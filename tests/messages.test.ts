import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addWrap,
  EthMock,
  HiveMock,
  startMocks,
  until,
  watchRejections,
} from './mock'

const crashes = watchRejections()
const hive = new HiveMock(['op1', 'op2'], 2)
const eth = new EthMock()
// Signatures of unknown signers are ignored before they are read
eth.signers = [['op1', '0x' + '11'.repeat(20)]]
await startMocks(hive, eth)

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { startListening } = await import('@/network/startListening')
startListening()
const { operators } = await import('@/network/Operators')
const { addedChainServices } = await import('@/blockchain')
addedChainServices.ETHHIVE.start()
const { governance } = await import('@/governance/Governance')
const { Proposal } = await import('@/governance/Proposal')

const receive = (type: string, data: any) =>
  (p2pNetwork as any).handleMessage(
    { type, data, private: true, timestamp: Date.now() },
    { id: 'peer' }
  )

test('F2: malformed messages do not stop the node', async (t) => {
  await until('operators', () => operators.size === 2)
  const wrap = await addWrap('aa')
  const { msgHash } = wrap
  const time = Math.floor(Date.now() / 1000) * 1000
  const proposal = new Proposal('ETHHIVE', 'pause', time, 5, 'null')
  await (proposal as any).build?.()
  governance.proposals.set(proposal.proposalKey, proposal)

  for (const operator of ['x', 'op1']) {
    for (const signature of [
      '',
      'zz',
      '0x',
      '0x' + 'ff'.repeat(65),
      'ff'.repeat(65),
    ]) {
      await receive('WRAP_SIGNATURES', {
        msgHash,
        operators: [operator],
        signatures: [signature],
      })
      await receive('GOVERNANCE', {
        proposalKey: proposal.proposalKey,
        operator,
        signature,
      })
    }
  }
  await receive('PEER_LIST', {
    peers: ['%', '', 'bad host', '1.2.3.4:99999'],
  })
  assert.equal(proposal.signatures.size, 0)
  assert.equal(wrap.signatures.size, 0)
  t.mock.method(wrap, 'addSignature', async () => {
    throw new Error('RPC is down')
  })
  await receive('WRAP_SIGNATURES', {
    msgHash,
    operators: ['op1'],
    signatures: ['0x'],
  })
  assert.deepEqual(crashes, [])
})
