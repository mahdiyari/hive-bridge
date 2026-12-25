import assert from 'node:assert/strict'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { test } from 'node:test'
import express from 'express'
import { EthMock, HiveMock, startMocks, until } from './mock'

await startMocks(new HiveMock(['op1'], 1), new EthMock())
await import('@/network/P2PNetwork')
const { API } = await import('@/network/API')
const { operators } = await import('@/network/Operators')
const { addedChainServices } = await import('@/blockchain')
await until('operators', () => operators.size === 1)

const app = express()
API(app)
const server = http.createServer(app).listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const status = async () => (await fetch(`${url}/status`)).json() as any

test('F42: not healthy when the chains are not read', async () => {
  operators.get('op1')!.updateLastSeen()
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
