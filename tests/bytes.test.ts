import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authority, EthMock, HiveMock, publicKeyOf, startMocks } from './mock'

/**
 * Operators must build identical transactions, also when they run different versions.
 * If one of these fails, then a release must be coordinated between all operators
 */
await startMocks(new HiveMock(['op1'], 1), new EthMock())
const { buildAccountUpdate, buildPayout } = await import('@/utils/hive.utils')
const { addedChainServices } = await import('@/blockchain')

test('the bytes of an unwrap are the same in every version', async () => {
  const memo = 'ETH:0x' + 'ab'.repeat(32)
  const trx = await buildPayout(
    { to: 'alice', amount: '16.001 HIVE', memo },
    Date.parse('2026-12-20T10:00:17Z')
  )
  assert.equal(trx.digest().txId, '591727b69d2cc161c0e0461c9275cc4bc843d616')
})

test('the bytes of a signer change are the same in every version', async () => {
  const accounts = {
    'a-b': 1,
    'a.bc': 1,
    abc: 1,
    bridge2: 1,
    bridge5: 1,
    z1: 1,
  }
  const active = authority(2, accounts, { direct: 1 })
  const trx = await buildAccountUpdate(active, publicKeyOf('memo'), 598_900_000)
  assert.equal(trx.digest().txId, '7540b85141985e556b7085b9835afeb797b8c708')
})

test('the hashes are the same as in the contract', () => {
  // The same ones are in test/WrappedHive.ts of hive-bridge-eth
  const { ETHHIVE, ETHHBD } = addedChainServices
  const address = '0x' + '11'.repeat(20)
  const trxId = 'ab'.repeat(20)
  assert.deepEqual(
    [
      ETHHIVE.hashWrapMsg(address, 16001, trxId, 3, 7),
      ETHHBD.hashWrapMsg(address, 16001, trxId, 3, 7),
      ETHHBD.hashProposal('add-signer', 7000, [address, 'alice']),
      ETHHBD.hashProposal('remove-signer', 7000, ['alice']),
      ETHHBD.hashProposal('update-threshold', 7000, [3]),
      ETHHBD.hashProposal('pause', 7000, []),
      ETHHBD.hashProposal('unpause', 7000, []),
    ],
    [
      '0x22a15349bd81cf12fdd8ec5c3db6f6438a2657ac5f71cdc8dc067ffff98230c0',
      '0xb2f174fed3b7c108a8341ad741d5475b85d845a59b18b1108ae8f9461c2f8192',
      '0xe81d77ea45339868e68d5b70527f278edbe706d68e987e7b44a02be4073621fc',
      '0xb5108a52bd44fc43ae531507581543efe59a18e4194e06052910300204048cb3',
      '0x81f651edb46b6df841db349c828ba1195c54f20062441155b37f654256fffce7',
      '0x017326de3cd8d58d5e18b3d544e505de543261f53dfb69c28bea937b24515061',
      '0xe90d0c50c77acb01309337aea9aeca912269e34881de925ef0d7dfbd414e0dbe',
    ]
  )
})
