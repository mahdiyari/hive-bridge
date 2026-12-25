import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  badGateway,
  EthMock,
  HiveMock,
  keyOf,
  speedUp,
  startMocks,
  until,
  wait,
  watchRejections,
} from './mock'

const crashes = watchRejections()
speedUp(50)
const hive = new HiveMock(['op1', 'op2', 'op3'], 2, ['newop'])
await startMocks(hive, new EthMock(), 'op1')

const { p2pNetwork } = await import('@/network/P2PNetwork')
const { operators } = await import('@/network/Operators')
const { HiveService } = await import('@/blockchain/hive/HiveService')
const { Governance, proposals } = await import('@/governance/Governance')
await until('operators', () => operators.size === 3)

const hiveService = new HiveService()
new Governance(hiveService)
hiveService.start()

const signers = () =>
  hive.accounts.bridge4.active.account_auths.map((a: any) => a[0])
/** Another operator votes over P2P */
const vote = async (key: string, operator: string) => {
  const proposal = proposals.get(key as any)!
  const signature = keyOf(operator)
    .sign(proposal.trx!.digest().digest)
    .customToString()
  await proposal.vote(operator, signature)
}

test('F27: rejected broadcasts and RPC errors do not stop the node or lose the proposal', async () => {
  const real = hive.handler
  let failReads = 3
  let failBroadcasts = 3
  hive.handler = (method, params) => {
    if (
      method.endsWith('get_accounts') &&
      params[0][0] === 'bridge4' &&
      failReads-- > 0
    )
      throw badGateway
    if (method.endsWith('broadcast_transaction') && failBroadcasts-- > 0)
      throw new Error('rejected')
    return real(method, params)
  }
  const block = hive.transfer(
    'op1',
    '0.001 HIVE',
    'governance:HIVE:start:add-signer:newop:0'
  )
  const key = `HIVE:add-signer:newop:${block}`
  await until('the proposal signed by us', () =>
    proposals.get(key as any)?.signatures.has('op1')
  )
  await vote(key, 'op2')
  await until('the new signer', () => signers().includes('newop'))
  await wait(100)
  assert.deepEqual(crashes, [])
})
void p2pNetwork
