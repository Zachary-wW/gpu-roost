import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, basename, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { quote } from './shell.mjs'
import { readRegistry } from './registry.mjs'

const bundle = fileURLToPath(new URL('..', import.meta.url))
const skill = join(bundle, 'skills/gpu-roost/SKILL.md')
const home = homedir()
const targets = new Map([
  ['cli', join(home, '.local/bin/gpu-roost')],
  ['codex', join(home, '.agents/skills/gpu-roost/SKILL.md')],
  ['claude', join(home, '.claude/skills/gpu-roost/SKILL.md')],
])

function executable(path) {
  try {
    accessSync(path, constants.X_OK)
    return lstatSync(realpathSync(path)).isFile()
  } catch {
    return false
  }
}

function installedRoot() {
  const root = dirname(bundle)
  try {
    const current = readFileSync(join(root, 'current'), 'utf8').trim()
    const key = basename(root)
    if (
      /^[a-f0-9]{64}$/.test(current) &&
      current === basename(bundle) &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]*\.gpu-roost$/.test(key)
    )
      return root
  } catch {}
  return null
}

function nodeBinary() {
  const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']
  if (basename(process.execPath) === 'node') candidates.push(process.execPath)
  return candidates.find(path => {
    if (!executable(path)) return false
    try {
      const version = execFileSync(path, ['--version'], { encoding: 'utf8', timeout: 1500 })
      const [, major, minor] = /^v(\d+)\.(\d+)/.exec(version)
      return Number(major) > 22 || (Number(major) === 22 && Number(minor) >= 13)
    } catch {
      return false
    }
  })
}

// Follow Orca's active revision on every invocation, including after upgrades.
function wrapper(root, node) {
  return [
    '#!/bin/sh',
    'set -eu',
    'root=' + quote(root),
    'version=$(cat "$root/current")',
    'case "$version" in *[!a-f0-9]*|"") exit 1 ;; esac',
    'exec ' + quote(node) + ' "$root/$version/bin/gpu-roost.mjs" "$@"',
    '',
  ].join('\n')
}

function state(key, path) {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 65536) return 'conflict'
    const text = readFileSync(path, 'utf8')
    if (key !== 'cli') return text === readFileSync(skill, 'utf8') ? 'installed' : 'conflict'
    const root = installedRoot()
    const node = /^exec '([^'\n]+\/node)' /m.exec(text)?.[1]
    if (!root || !node || !isAbsolute(node) || text !== wrapper(root, node)) return 'conflict'
    return executable(node) && executable(path) ? 'installed' : 'broken'
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing'
    throw error
  }
}

function status() {
  const files = Object.fromEntries([...targets].map(([key, path]) => [key, state(key, path)]))
  const resolved = (process.env.PATH || '')
    .split(':')
    .filter(isAbsolute)
    .map((dir) => join(dir, 'gpu-roost'))
    .find(executable)
  const onPath =
    files.cli === 'installed' &&
    !!resolved &&
    realpathSync(resolved) === realpathSync(targets.get('cli'))
  let granted = null
  try {
    granted = readRegistry().filter((row) => row.grant).length
  } catch {}
  return { files, onPath, granted, canLink: !!installedRoot() && !!nodeBinary() }
}

function install(key) {
  const path = targets.get(key)
  if (!path) throw Error('Unknown installation target')
  if (state(key, path) !== 'missing') return status()
  const root = installedRoot()
  const node = nodeBinary()
  if (key === 'cli' && (!root || !node))
    throw Error('Install GPU Roost in Orca and Node.js 22.13 or later first')
  const body = key === 'cli' ? wrapper(root, node) : readFileSync(skill, 'utf8')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, body, { flag: 'wx', mode: key === 'cli' ? 0o700 : 0o600 })
  return status()
}

function probe() {
  if (status().files.cli !== 'installed') throw Error('Check the gpu-roost installation')
  const messages = [
    {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'gpu-roost', version: '1' },
        capabilities: {},
      },
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
  ]
  const input = messages.map((msg) => JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n').join('')
  const output = execFileSync(targets.get('cli'), ['mcp', '--read-only'], {
    input,
    encoding: 'utf8',
    timeout: 5000,
    stdio: 'pipe',
  })
  const replies = output
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row))
  const tools = replies.find((r) => r.id === 2)?.result?.tools
  if (!tools?.some((t) => t.name === 'discover')) throw Error('MCP discovery tool missing')
  return { count: tools.length }
}

export function registerSetup(orca) {
  orca.panels.handle('setup.status', status)
  orca.panels.handle('setup.install', ({ key }) => install(key))
  orca.panels.handle('setup.probe', probe)
}
