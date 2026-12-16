import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { quote } from '../src/shell.mjs'

const pluginKey = process.argv[2] || 'local.remote-fleet'
if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.remote-fleet$/.test(pluginKey))
  throw Error('请提供安装结果中的 publisher.remote-fleet')
const root = join(homedir(), 'Library/Application Support/orca/plugins', pluginKey)
if (!existsSync(join(root, 'current'))) throw Error('未找到已安装的插件，请检查安装结果中的 pluginKey')
const version = readFileSync(join(root, 'current'), 'utf8').trim()
if (!/^[a-f0-9]{64}$/.test(version)) throw Error('无法识别已安装版本')
const cli = join(root, version, 'bin/oremote.mjs')
if (!existsSync(cli)) throw Error('没有找到已安装的 oremote.mjs')
const dir = join(homedir(), '.local/bin')
mkdirSync(dir, { recursive: true, mode: 0o700 })
const target = join(dir, 'oremote')
const wrapper = [
  '#!/bin/sh',
  'set -eu',
  'root=' + quote(root),
  'version=$(cat "$root/current")',
  'case "$version" in *[!a-f0-9]*|"") exit 1 ;; esac',
  'exec ' + quote(process.execPath) + ' "$root/$version/bin/oremote.mjs" "$@"',
  '',
].join('\n')
if (existsSync(target)) {
  if (readFileSync(target, 'utf8') !== wrapper)
    throw Error('已存在其他 oremote 入口，保留原文件。请先检查 ~/.local/bin/oremote')
} else writeFileSync(target, wrapper, { mode: 0o700, flag: 'wx' })
console.log(target)
