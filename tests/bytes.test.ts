import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authority, BaseMock, HiveMock, publicKeyOf, startMocks } from './mock'

/**
 * Operators must build identical transactions, also when they run different versions.
 * If one of these fails, then a release must be coordinated between all operators
 */
await startMocks(new HiveMock(['op1'], 1), new BaseMock())
const { buildAccountUpdate, buildPayout } = await import('@/utils/hive.utils')
const { addedChainServices } = await import('@/blockchain')

test('the bytes of an unwrap are the same in every version', async () => {
  const memo = 'BASE:0xc27F641264023eEBfE100F43A6BDA1B5546d8cd2:12'
  const trx = await buildPayout(
    { to: 'alice', amount: '16.001 HIVE', memo },
    Date.parse('2026-12-20T10:00:17Z')
  )
  assert.equal(trx.digest().txId, 'b55c674dcab5c2326374ad7ac29234ae0a78b598')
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
  // The same ones are in test/WrappedHive.ts of hive-bridge-base
  const { BASEHIVE, BASEHBD } = addedChainServices
  const address = '0x' + '11'.repeat(20)
  const trxId = 'ab'.repeat(20)
  assert.deepEqual(
    [
      BASEHIVE.hashWrapMsg(address, 16001, trxId, 3, 7),
      BASEHBD.hashWrapMsg(address, 16001, trxId, 3, 7),
      BASEHBD.hashProposal('add-signer', 7000, [address, 'alice']),
      BASEHBD.hashProposal('remove-signer', 7000, ['alice']),
      BASEHBD.hashProposal('update-threshold', 7000, [3]),
      BASEHBD.hashProposal('pause', 7000, []),
      BASEHBD.hashProposal('unpause', 7000, []),
    ],
    [
      '0xef3070a78ff20b09695ab9c84bf2c14e1df83d96f0879ea0071cc464f52cf6e4',
      '0xf190a4143cac781f047a4a6123f690eff59da271e7e2347543ad4b61a0c2417e',
      '0x969efae1b472971bda0cdc1ba2e9cbdf485b5aebf37a9d0c026feecb9fab4e29',
      '0xe775a71f230653b2a2c4617250c6ba5ca3e99cffaea66e7628c092b7323d3752',
      '0x11ed4088352ebe09952341287b408ab7f0bb7829f25b87eeb8387c9cfdeabc8d',
      '0x210505ca9fac5c4d33ce8289822d0d91e2fbd07223bb1cfda9012a180d5ac667',
      '0x28f2d2c2bd96c2611ff07b51dc6cc7f75f92d9d9dbcc0dc05721db4ad06be90e',
    ]
  )
})
