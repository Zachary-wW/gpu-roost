import { launch } from './jobs.mjs'
import { overview, capture, route, command } from './transport.mjs'
import { readRegistry, lookup, identity } from './registry.mjs'
import { collectHostGpuSnapshot } from './host-gpu.mjs'
import { collectResourceSnapshot } from './resource-read.mjs'
import { taskBoard } from './tasks.mjs'
import { readClaimList } from './claims.mjs'

export async function dashboard(
  view,
  { signal, name, rows = readRegistry(), collectPlacements = true } = {},
) {
  const updated = new Date().toISOString()
  if (view === 'tasks') {
    const targets = rows.filter((t) => t.kind !== 'cluster' && (name === undefined || t.name === name))
    if (name !== undefined && !targets.length) throw Error('请选择具体目标')
    const states = await overview(rows, targets)
    return { updated, tasks: await taskBoard(rows, states, signal) }
  }
  if (view !== 'gpu') throw Error('看板类型错误')
  if (name !== undefined && !rows.some((row) => row.name === name)) throw Error('请选择具体目标')
  const collect = collectPlacements ? collectResourceSnapshot : collectHostGpuSnapshot
  const snapshot = await collect(rows, {
    references: name === undefined ? undefined : [name],
    signal,
  })
  return { updated: snapshot.generatedAt, snapshot }
}

export async function resourceLedger({
  signal,
  rows = readRegistry(),
  collect = collectResourceSnapshot,
  claims,
} = {}) {
  const claimRead =
    claims === undefined
      ? Promise.resolve(readClaimList())
      : Promise.resolve(claims)
  const [snapshotResult, claimResult] = await Promise.allSettled([
    collect(rows, { signal }),
    claimRead,
  ])
  if (snapshotResult.status === 'rejected') throw snapshotResult.reason
  return {
    snapshot: snapshotResult.value,
    ...(claimResult.status === 'fulfilled'
      ? { claims: claimResult.value }
      : {
          claimsError:
            claimResult.reason instanceof Error
              ? claimResult.reason.message
              : String(claimResult.reason),
        }),
  }
}
