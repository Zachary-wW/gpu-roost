import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
test('heuristic GPU placement API is retired', () => {
  assert.equal(existsSync(root + 'src/gpu.mjs'), false)
  const cli = readFileSync(root + 'bin/oremote.mjs', 'utf8')
  assert.match(cli, /启发式 GPU 选卡命令已移除/)
})
