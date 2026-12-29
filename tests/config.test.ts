import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

test('.env wins over the variables of the system and is not required', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'hive-bridge-'))
  t.after(() => rmSync(cwd, { recursive: true }))
  const file = JSON.stringify(resolve('src/core/config.ts'))
  const code = `import(${file}).then(({ config: { hive, general, base } }) =>
    console.log(JSON.stringify([{ ...hive.operator, gasKey: base.gasKey }, general])))`
  const read = (dotenv?: string) => {
    if (dotenv) writeFileSync(join(cwd, '.env'), dotenv)
    const args = ['--import', import.meta.resolve('tsx'), '-e', code]
    const env = { PATH: process.env.PATH, USERNAME: 'system' }
    const [operator, general] = JSON.parse(
      execFileSync(process.execPath, args, { cwd, env }).toString()
    )
    const { host, port, logLevel, knownPeers } = general
    return { ...operator, host, port, logLevel, knownPeers }
  }
  const rest = { logLevel: undefined, knownPeers: [] }
  assert.deepEqual(read(), {
    username: 'system',
    host: '::',
    port: 3018,
    ...rest,
  })
  const custom = [
    '# USERNAME="old"',
    'USERNAME="alice" # me',
    `ACTIVE_KEY='" 5Jkey "'`,
    'BASE_GAS_KEY="0xkey"',
    'PORT=4000',
    'HOST=127.0.0.1',
    'LOG_LEVEL=DEBUG',
    'PEERS="1.1.1.1:3018, [2a01::1]:3018,"',
  ]
  assert.deepEqual(read(custom.join('\r\n')), {
    username: 'alice',
    activeKey: '5Jkey',
    gasKey: '0xkey',
    host: '127.0.0.1',
    port: 4000,
    logLevel: 'debug',
    knownPeers: ['1.1.1.1:3018', '[2a01::1]:3018'],
  })
  // null is what JSON makes of NaN, and with that the node can't open the port
  assert.equal(read('PORT=127.0.0.1:3018').port, null)
})
