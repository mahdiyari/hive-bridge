import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addProposal,
  addWrap,
  BaseMock,
  HiveMock,
  startMocks,
  watchRejections,
} from './mock'

const crashes = watchRejections()
const hive = new HiveMock(['op1', 'op2'], 2)
const base = new BaseMock()
// Signatures of unknown signers are ignored before they are read
base.signers = [['op1', '0x' + '11'.repeat(20)]]
await startMocks(hive, base)

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { startListening } = await import('@/network/startListening')
startListening()
const { startOperators } = await import('@/network/Operators')
const { addedChainServices } = await import('@/blockchain')
addedChainServices.BASEHIVE.start()

const receive = (type: string, data: any) =>
  (p2pNetwork as any).handleMessage(
    { type, data, private: true, timestamp: Date.now() },
    { id: 'peer' }
  )

test('malformed messages do not stop the node', async (t) => {
  await startOperators()
  const wrap = await addWrap('aa')
  const { msgHash } = wrap
  const proposal = await addProposal('BASEHIVE', 'pause:null', ['op1'])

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
        proposalKey: proposal.start.proposalKey,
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
