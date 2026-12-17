import { execFile, execFileSync } from 'node:child_process'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { command, connected, route, sessionArgs } from './transport.mjs'
import { framed } from './status.mjs'

const sensitive =
  /(?:secret|credential|password|passwd|token|id_rsa|id_dsa|id_ed25519|id_ecdsa|kubeconfig|(?:^|[._-])(?:env|key|pem|p12|pfx|ppk|jks|keystore|netrc|targets\.json)(?:$|[._-]))/i

function manifest(paths) {
  const git = (...args) => execFileSync('git', args, { maxBuffer: 16 * 1024 * 1024 })
  if (git('rev-parse', '--show-prefix').length !== 1) throw Error('请从 Git 项目根目录同步')
  const entries = new TextDecoder('utf-8', { fatal: true }).decode(git('ls-files', '-z', '--stage'))
  const tracked = new Map()
  for (const row of entries.split('\0')) {
    if (!row) continue
    const tab = row.indexOf('\t')
    const path = row.slice(tab + 1)
    if (
      path.startsWith('/') ||
      !/^100(644|755) [a-f0-9]+ 0\t/.test(row) ||
      /[\x00-\x1f\x7f\\]/.test(path)
    )
      continue
    if (path.split('/').some((p) => !p || p.startsWith('.') || sensitive.test(p))) continue
    tracked.set(path, row.startsWith('100755'))
  }
  const files = []
  let size = 0
  for (const path of paths.size ? paths : tracked.keys()) {
    if (!tracked.has(path)) throw Error('仅支持非敏感、非隐藏的 Git 跟踪文件：' + JSON.stringify(path))
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent))
      if (!lstatSync(parent).isDirectory()) throw Error('目录不能是符号链接：' + parent)
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) throw Error('只支持无硬链接的普通文件：' + path)
      size += stat.size
      if (size > 16 * 1024 * 1024 || files.length >= 2000)
        throw Error('每次最多 2000 个文件、16 MiB，请指定部分文件')
      const data = readFileSync(fd)
      if (data.length !== stat.size) throw Error('读取期间文件发生变化：' + path)
      const text = data.toString('latin1')
      if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) throw Error('检测到私钥：' + path)
      if (/\b(?:gh[pousr]_|github_pat_|AKIA|sk-)[\w-]{16,}|client-key-data\s*:\s*\S{10,}/i.test(text))
        throw Error('检测到疑似凭证：' + path)
      files.push([path, tracked.get(path), data.toString('base64')])
    } finally {
      closeSync(fd)
    }
  }
  if (!files.length) throw Error('没有可同步的文件')
  return { files, size }
}

// Publish complete files atomically. A no-clobber link also handles competing writers.
const receiver = `
import base64, json, os, stat, sys, uuid
root, overwrite, files = json.load(sys.stdin)
os.umask(0o077)
def enter(part):
    fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    os.fchdir(fd)
    os.close(fd)
enter('/')
for part in root.split('/'):
    if part:
        enter(part)
base = os.open('.', os.O_RDONLY)
for path, executable, encoded in files:
    os.fchdir(base)
    *parents, name = path.split('/')
    for part in parents:
        try:
            os.mkdir(part, 0o700)
        except FileExistsError:
            pass
        enter(part)
    try:
        mode = os.lstat(name).st_mode
    except FileNotFoundError:
        pass
    else:
        if not overwrite or not stat.S_ISREG(mode):
            sys.exit('拒绝覆盖 ' + path + '，仅可用 --overwrite 替换普通文件')
    tmp = '.gpu-roost-' + uuid.uuid4().hex
    out = open(tmp, 'xb')
    try:
        with out:
            out.write(base64.b64decode(encoded, validate=True))
            os.fchmod(out.fileno(), 0o700 if executable else 0o600)
        if overwrite:
            os.replace(tmp, name)
            tmp = None
        else:
            os.link(tmp, name)
    finally:
        if tmp:
            os.unlink(tmp)
`

async function send(item, host, input) {
  const r = await route(host)
  if (!(await connected(r))) throw Error('请先登录 SSH 主机')
  const frame = framed(command({ ...item, cwd: '' }, ['python3', '-I', '-S', '-c', receiver]))
  const args = sessionArgs(r, false, frame.script)
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/ssh',
      args,
      { encoding: 'buffer', timeout: 120000 },
      (error, stdout, stderr) => {
        if (error) reject(Error(stderr.toString().slice(-350) || 'SSH 同步中断'))
        else resolve({ stdout, stderr })
      },
    )
    child.stdin?.on('error', (error) => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin?.end(input)
  })
  const { code, body } = frame.decode(stdout)
  if (code)
    throw Error('同步失败，可能已部分写入：' + (stderr.toString() || body.toString()).slice(-350))
}

export async function syncProject(item, host, args) {
  const { cwd } = item
  if (
    item.kind === 'cluster' ||
    !cwd?.startsWith('/') ||
    !cwd.replaceAll('/', '') ||
    cwd.split('/').some((part) => part === '.' || part === '..')
  )
    throw Error('请为主机或容器指定非根目录的绝对路径')
  const paths = new Set(args)
  const apply = paths.delete('--apply')
  const overwrite = paths.delete('--overwrite')
  if ([...paths].some((p) => p.startsWith('-'))) throw Error('仅支持 --apply 和 --overwrite')
  const { files, size } = manifest(paths)
  console.log(
    item.name,
    cwd,
    files.length + ' 个文件',
    size + ' 字节',
    overwrite ? '允许覆盖' : '仅新增',
  )
  for (const [path] of files) console.log(path)
  if (!apply) return console.log('仅本地预览，未检查远端。确认无敏感内容后加 --apply 同步。')
  await send(item, host, JSON.stringify([cwd, overwrite, files]))
  console.log('同步完成')
}
