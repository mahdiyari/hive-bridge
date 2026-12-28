import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EthMock, HiveMock, publicKeyOf, startMocks } from './mock'

/**
 * Operators must build identical transactions, also when they run different versions.
 * If one of these fails, then a release must be coordinated between all operators
 */
await startMocks(new HiveMock(['op1'], 1), new EthMock())
const { buildAccountUpdate, buildPayout } = await import('@/utils/hive.utils')
const { addedChainServices } = await import('@/blockchain')

test('F35: the bytes of an unwrap are the same in every version', async () => {
  const memo = 'ETH:0x' + 'ab'.repeat(32)
  const trx = await buildPayout(
    { to: 'alice', amount: '16.001 HIVE', memo },
    Date.parse('2026-12-20T10:00:17Z')
  )
  assert.equal(trx.digest().txId, '591727b69d2cc161c0e0461c9275cc4bc843d616')
})

test('F35: the bytes of a signer change are the same in every version', async () => {
  const active = {
    weight_threshold: 2,
    account_auths: ['a-b', 'a.bc', 'abc', 'bridge2', 'bridge5', 'z1'].map(
      (name): [string, number] => [name, 1]
    ),
    key_auths: [[publicKeyOf('direct'), 1]] as [string, number][],
  }
  const trx = await buildAccountUpdate(
    active,
    publicKeyOf('memo'),
    598_900_000
  )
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
      '0x5f0c3800461cc9ebf82a7f451b0ccda5251a988d0ec7b9d2e7eb791cf83911cc',
      '0xe43c19554249d5940ecb7d9db6871be5261390cf811b462ca12970eafbfef01a',
      '0xf188f9dc63e9545dca8334cd034fb0cb277d899a314d2b3f4b240c3506239fc9',
      '0x7b8ca72518be38e3bb79f6b2fa7c8436909e15bb8fe9680b0231078d23062c41',
      '0xe0c9b3945867c416fdf0b87eb7cc5607b103909dc98fcfe0b4564ed365720d5b',
      '0x1352bdec113c4d7d1a3c1241b982af4d98037ba62bf0672367151145c4d4c518',
      '0x9020076862e8d40fcdf95160d4ac7e7c051ae9972b0b658583064eb642ced6f7',
    ]
  )
})
