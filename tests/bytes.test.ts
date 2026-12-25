import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EthMock, HiveMock, publicKeyOf, startMocks } from './mock'

/**
 * Operators must build identical transactions, also when they run different versions.
 * If one of these fails, then a release must be coordinated between all operators
 */
await startMocks(new HiveMock(['op1'], 1), new EthMock())
const { buildAccountUpdate, buildHiveTransfer } = await import(
  '@/utils/hive.utils'
)
const { addedChainServices } = await import('@/blockchain')

test('F35: the bytes of an unwrap are the same as in 1.0.0-beta.2', async () => {
  const trx = await buildHiveTransfer(
    'bridge4',
    'alice',
    '16.001 HIVE',
    'ETH:0x' + 'ab'.repeat(32),
    Date.parse('2026-12-20T10:00:17Z')
  )
  assert.equal(trx.digest().txId, '591727b69d2cc161c0e0461c9275cc4bc843d616')
})

test('F35: the bytes of a signer change are the same as in 1.0.0-beta.2', async () => {
  const active = {
    weight_threshold: 2,
    account_auths: ['a-b', 'a.bc', 'abc', 'bridge2', 'bridge5', 'z1'].map(
      (name) => [name, 1]
    ),
    key_auths: [[publicKeyOf('direct'), 1]],
  }
  const trx = await buildAccountUpdate(
    'bridge4',
    active,
    publicKeyOf('memo'),
    598_900_000
  )
  assert.equal(trx.digest().txId, '7540b85141985e556b7085b9835afeb797b8c708')
})

test('the hash of a wrap is the same as in 1.0.0-beta.2', () => {
  const hash = addedChainServices.ETHHIVE.hashWrapMsg(
    '0x' + '11'.repeat(20),
    16001,
    'ab'.repeat(20),
    3
  )
  assert.equal(
    hash,
    '0x9afac8189c2b6c354b5bc39254f160061065157167b4b25fae28ec2df221c689'
  )
})
