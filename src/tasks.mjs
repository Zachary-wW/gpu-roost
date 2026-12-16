import { lookup, identity } from './registry.mjs'
import { route, capture, command } from './transport.mjs'
import { scopedJobs } from './jobs.mjs'

export async function taskBoard(rows, targets, signal) {
  const results = []
  const pending = targets.entries()
  async function next() {
    for (const [i, { name, active }] of pending) {
      signal?.throwIfAborted()
      const result = { name, jobs: [] }
      results[i] = result
      if (!active) {
        result.error = '未连接'
        continue
      }
      const { item, host } = lookup(name, rows)
      try {
        const output = await capture(
          await route(host),
          command({ ...item, cwd: '' }, scopedJobs(identity(name, rows))),
          signal,
        )
        for (const line of output.split('\n')) {
          if (!line) continue
          const match = /^(.+?) (j-[a-f0-9]{8}-[a-f0-9]{3}) (running|unknown|exit=\d+)(?: (.*))?$/.exec(
            line,
          )
          if (!match) throw Error('无法解析任务状态')
          const [, time, id, status, label = ''] = match
          result.jobs.push({ time, id, status, label })
        }
      } catch {
        result.error = '任务查询失败，请验证目标'
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, next))
  signal?.throwIfAborted()
  return results
}
