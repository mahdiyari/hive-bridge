import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { ethers } from 'ethers'
import { checkSettings } from '@/core/checkSettings'
import { config } from '@/core/config'
import { logger } from '@/utils/logger'
import { keyOf } from './mock'

const warning = mock.method(logger, 'warning', () => {})
mock.method(logger, 'info', () => {})
const { operator } = config.hive
/** The warnings of a start with these settings */
const check = (username?: string, activeKey?: string) => {
  warning.mock.resetCalls()
  Object.assign(operator, { username, activeKey })
  checkSettings()
  return warning.mock.calls.map(({ arguments: [message] }) => String(message))
}

test('a wrong key stops the node, and without one it says that it only watches', () => {
  const key = keyOf('op1').toString()
  assert.deepEqual(check('op1', key), [])
  for (const username of [undefined, 'op1']) {
    assert.match(check(username).join(), /^No ACTIVE_KEY .* only watches$/)
  }
  assert.throws(() => check(undefined, key), /both USERNAME and ACTIVE_KEY/)
  const typo = key.slice(0, -1) + (key.endsWith('x') ? 'y' : 'x')
  const publicKey = keyOf('op1').createPublic().toString()
  for (const bad of ['your-active-key', typo, publicKey]) {
    assert.throws(() => check('op1', bad), {
      message: 'ACTIVE_KEY in .env is not a private key',
    })
  }
})

test('less than three nodes of a chain stop the node, on the testnet it only warns', () => {
  const { hive, eth } = config
  const key = keyOf('op1').toString()
  const [two, three] = [2, 3].map((n) => hive.nodes.slice(0, n))
  hive.nodes = eth.sepolia.nodes = two
  assert.match(check('op1', key).join(), /^HIVE_NODES has .*,ETH_NODES has /)
  eth.testing = false
  assert.throws(() => check('op1', key), /^Error: HIVE_NODES has less than 3/)
  hive.nodes = three
  eth.mainnet.nodes = two
  assert.throws(() => check('op1', key), /^Error: ETH_NODES has less than 3/)
  eth.mainnet.nodes = three
  assert.deepEqual(check('op1', key), [])
})

test('without testing the node uses the contracts and the chain of mainnet', async () => {
  const { mainnet, sepolia } = config.eth
  config.eth.testing = false
  const [hive, hbd] = ['11', '22'].map((n) => '0x' + n.repeat(20))
  mainnet.contract = { hive, hiveGenesis: 7, hbd, hbdGenesis: 8 }
  sepolia.contract = { hive: hbd, hiveGenesis: 1, hbd: hive, hbdGenesis: 1 }
  const { addedChainServices } = await import('@/blockchain')
  const { ETHHIVE, ETHHBD } = addedChainServices
  assert.deepEqual(
    [ETHHIVE, ETHHBD].map((s) => [s.symbol, s.contractAddress, s.genesis]),
    [
      ['HIVE', hive, 7],
      ['HBD', hbd, 8],
    ]
  )
  // The signatures are for mainnet too
  const hash = ethers.TypedDataEncoder.hash(
    { name: 'Wrapped HIVE', version: '1', chainId: 1, verifyingContract: hive },
    { Pause: [{ name: 'startedAt', type: 'uint256' }] },
    { startedAt: 5 }
  )
  assert.equal(ETHHIVE.hashProposal('pause', 5000, []), hash)
})
