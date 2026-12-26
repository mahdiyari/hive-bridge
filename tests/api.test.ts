import assert from 'node:assert/strict'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { test } from 'node:test'
import express from 'express'
import { EthMock, HiveMock, startMocks, until } from './mock'

const eth = new EthMock()
eth.views.multisigThreshold = 1
await startMocks(new HiveMock(['op1'], 1), eth)
const { API } = await import('@/network/API')
const { operators } = await import('@/network/Operators')
const { addedChainServices } = await import('@/blockchain')
const { pendingWraps } = await import('@/core/Wraps')
await until('operators', () => operators.size === 1)

const app = express()
API(app)
const server = http.createServer(app).listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const status = async () => (await fetch(`${url}/status`)).json() as any

test('F42: not healthy when the chains are not read', async () => {
  operators.get('op1')!.lastHeartbeat = Date.now()
  assert.equal((await status()).bridge_health, 'UNKNOWN')
  const { hiveService } = await import('@/blockchain/hive/HiveService')
  await hiveService.refresh()
  for (const service of Object.values(addedChainServices)) service.start()
  await until(
    'healthy',
    async () => (await status()).bridge_health === 'HEALTHY'
  )
  addedChainServices.ETHHBD.lastPolledAt -= 6 * 60 * 1000
  assert.equal((await status()).bridge_health, 'UNKNOWN')
  // Peers use it to see if we are public
  assert.equal((await status()).status, 'OK')
})

test('F43: no stack traces, usernames in any case, readable pagination', async () => {
  assert.doesNotMatch(
    await (await fetch(`${url}/pending-hive-wraps/%`)).text(),
    /node_modules/
  )
  const res = await fetch(`${url}/pending-hive-wraps/Alice`)
  assert.equal(res.status, 200)
  assert.match(
    res.headers.get('access-control-expose-headers') ?? '',
    /X-Total-Count/
  )
})

test('F43: the lists of a user have pages, the newest first', async () => {
  for (const i of [1, 2, 3]) {
    pendingWraps.addNewWrap(
      'ETH',
      'HIVE',
      addedChainServices.ETHHIVE,
      '0x' + '11'.repeat(20),
      10_000,
      `trx${i}`,
      0,
      'alice',
      `hash${i}`,
      Date.now()
    )
  }
  const get = async (path: string) => {
    const res = await fetch(`${url}/pending-hive-wraps${path}`)
    const wraps: any = await res.json()
    return [
      res.headers.get('x-total-count'),
      ...wraps.map((w: any) => w.msgHash),
    ]
  }
  await until('the wraps', async () => (await get('')).length === 4)
  for (const user of ['', '/alice', '/0x' + '11'.repeat(20)]) {
    assert.deepEqual(await get(`${user}?limit=2`), ['3', 'hash3', 'hash2'])
    assert.deepEqual(await get(`${user}?limit=2&offset=2`), ['3', 'hash1'])
    assert.deepEqual(await get(`${user}?sort=asc&limit=1`), ['3', 'hash1'])
  }
  for (const other of ['/bob', '/0x' + '22'.repeat(20)]) {
    assert.deepEqual(await get(other), ['0'])
  }
})
