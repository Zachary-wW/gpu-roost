import { posix } from 'node:path'
import { line, quote } from './shell.mjs'

const label = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
export function kubePath(value) {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.length > 1024 ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw Error('请填写开发机上的 kubeconfig 绝对路径')
  return value
}
export function clusterFields(t) {
  if (
    typeof t.context !== 'string' ||
    !t.context.trim() ||
    t.context.length > 512 ||
    /[\x00-\x1f\x7f]/.test(t.context)
  )
    throw Error('请填写 kubeconfig 上下文')
  if (typeof t.namespace !== 'string' || !label.test(t.namespace)) throw Error('命名空间格式错误')
  return {
    kind: 'cluster',
    kubeconfig: kubePath(t.kubeconfig),
    context: t.context,
    namespace: t.namespace,
  }
}
export function podFields(t) {
  if (typeof t.pod !== 'string' || t.pod.length > 253 || !t.pod.split('.').every((x) => label.test(x)))
    throw Error('Pod 名称不合法')
  if (typeof t.container !== 'string' || !label.test(t.container)) throw Error('请选择 Pod 容器')
  if (typeof t.uid !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(t.uid))
    throw Error('Pod 缺少 UID，请刷新后重新选择')
  return { kind: 'pod', pod: t.pod, uid: t.uid, container: t.container }
}
function kubectl(cluster, stream = false) {
  const c = clusterFields(cluster)
  return [
    'kubectl',
    '--kubeconfig=' + c.kubeconfig,
    '--context=' + c.context,
    '--namespace=' + c.namespace,
    ...(stream ? [] : ['--request-timeout=8s']),
  ]
}
const layout =
  '{range .items[*]}{.metadata.name}{"\\t"}{.metadata.uid}{"\\t"}{.status.phase}{"\\t"}{.spec.containers[*].name}{"\\n"}{end}'
export function podList(c) {
  return line([...kubectl(c), 'get', 'pods', '-o', 'jsonpath=' + layout])
}
export function parsePods(text) {
  if (!text.trim()) return []
  const rows = []
  for (const row of text.split('\n')) {
    if (!row.trim() || row.startsWith('Warning:')) continue
    const [pod, uid, phase, names] = row.trim().split('\t')
    if (!names) throw Error('无法解析 kubectl 输出，请核对版本和命名空间')
    for (const container of names.split(/\s+/))
      rows.push({ ...podFields({ pod, uid, container }), phase })
  }
  return rows.sort((a, b) => a.pod.localeCompare(b.pod))
}
export function clusterQuery(c, op) {
  const base = kubectl(c)
  if (op === 'pods') return podList(c)
  if (op === 'workloads')
    return line([
      ...base,
      'get',
      'statefulsets,jobs',
      '-o',
      'custom-columns=NAME:.metadata.name,READY:.status.readyReplicas,ACTIVE:.status.active,FINISHED:.status.succeeded',
    ])
  if (op === 'templates')
    return line([
      'find',
      posix.dirname(c.kubeconfig),
      '-maxdepth',
      '1',
      '-type',
      'f',
      '(',
      '-name',
      '*.yaml',
      '-o',
      '-name',
      '*.yml',
      ')',
      '-print',
    ])
  throw Error('请选择 Pod 后再执行命令')
}
export function contexts(path) {
  return line(['kubectl', '--kubeconfig=' + kubePath(path), 'config', 'get-contexts', '-o', 'name'])
}
// The check and the operation run on the same host and use the same explicit
// context. Kubernetes exec is addressed by name, so this isn't an atomic lock.
export function podCommand(t, argv, tty = false) {
  const p = podFields(t)
  const get = line([...kubectl(t.cluster), 'get', 'pod', p.pod, '-o', 'jsonpath={.metadata.uid}'])
  const run =
    argv === null
      ? [...kubectl(t.cluster), 'logs', p.pod, '-c', p.container, '--tail=80', '--limit-bytes=16384']
      : [
          ...kubectl(t.cluster, true),
          'exec',
          tty ? '-it' : '-i',
          p.pod,
          '-c',
          p.container,
          '--',
          ...argv,
        ]
  const script =
    'uid=$(' +
    get +
    ') || exit 70; if [ "$uid" != ' +
    quote(p.uid) +
    ' ]; then echo "Pod UID 已变化，请移除旧收藏并重新选择" >&2; exit 71; fi; exec ' +
    line(run)
  return line(['sh', '-c', script])
}
