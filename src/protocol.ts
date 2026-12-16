export type Target = {
  kind?: 'host' | 'docker' | 'cluster' | 'pod'
  kubeconfig?: string
  context?: string
  namespace?: string
  pod?: string
  uid?: string
  name: string
  target?: string
  port?: string
  detachProxy?: boolean
  cwd?: string
  parent?: string
  container?: string
}
export type Machine = Target & {
  active: boolean
  key?: string
  grant?: { key: string; access: Access }
  shared?: boolean
  issue?: string
}
export type Inventory = { rows: Machine[]; aliases: string[] }
export type Op =
  | 'shell'
  | 'check'
  | 'containers'
  | 'disconnect'
  | 'jobs'
  | 'logs'
  | 'pods'
  | 'pod-logs'
  | 'templates'
  | 'workloads'
  | 'gpu'
  | 'contexts'
export type Pod = { kind: 'pod'; pod: string; uid: string; phase: string; container: string }
export type Answer = { pods?: Pod[]; message?: string; containers?: string[]; output?: string }
declare module 'orca' {
  interface PluginRequests {
    'fleet.list': { output: Inventory }
    'fleet.save': { input: { old: string; item: Target }; output: Answer }
    'fleet.remove': { input: { name: string }; output: Answer }
    'fleet.action': { input: { name: string; op: Op; id?: string }; output: Answer }
  }
}

export type Access = 'off' | 'read' | 'execute'
export type View = 'gpu' | 'tasks'
type GPU = {
  uuid: string
  index: number
  model: string
  used: number
  total: number
  util: number
  reservedUntil?: number
}
type DeviceRow = { name: string; gpus: GPU[]; error?: string }
type Job = { id: string; time: string; status: string; label: string }
export type Board = {
  updated: string
  snapshot?: DeviceRow[]
  choice?: DeviceRow | null
  tasks?: { name: string; jobs: Job[]; error?: string }[]
}
declare module 'orca' {
  interface PluginRequests {
    'fleet.dashboard': { input: { view: View }; output: Board }
    'fleet.tick': { output: null }
    'fleet.access': { input: { name: string; key: string; access: Access }; output: Answer }
  }
}
