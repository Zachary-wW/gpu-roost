import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('plugin, MCP server and CLI agree on the public name', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url)))
  const name = 'gpu-roost'
  assert.equal(manifest.id, name)
  assert.deepEqual(manifest.contributes.mcpServers, [{ name, command: name, args: ['mcp'] }])
  const cli = fileURLToPath(new URL('../bin/' + name + '.mjs', import.meta.url))
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8', stdio: 'pipe' })
  for (const usage of help.trim().split('\n')) assert.ok(usage.startsWith(name + ' '), usage)
})
