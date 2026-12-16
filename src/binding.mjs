import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { identity, lookup, readRegistry, dir } from './registry.mjs'

const projects = join(dir, 'projects')
const pathFor = (root) => join(projects, createHash('sha256').update(root).digest('hex') + '.json')
export function bind(name, cwd = process.cwd()) {
  const file = pathFor(realpathSync(cwd))
  if (name === null) {
    try {
      unlinkSync(file)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    return
  }
  const rows = readRegistry()
  if (lookup(name, rows).item.kind === 'cluster') throw Error('请绑定具体主机或容器')
  mkdirSync(projects, { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify({ name, key: identity(name, rows) }), { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
}
export function preferred(rows = readRegistry(), cwd = process.cwd()) {
  let root = realpathSync(cwd)
  while (true) {
    try {
      const { name, key } = JSON.parse(readFileSync(pathFor(root), 'utf8'))
      return rows.some((t) => t.name === name) && key === identity(name, rows) ? name : null
    } catch (e) {
      if (e.code !== 'ENOENT') throw Error('项目绑定无效，请重新绑定')
    }
    if (dirname(root) === root) return null
    root = dirname(root)
  }
}
