import { framed } from './status.mjs'
import { pipeline } from 'node:stream/promises'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync, readFileSync, unlinkSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dir, readRegistry, validContainer, lookup } from './registry.mjs'

import { quote, line } from './shell.mjs'
export { quote, line } from './shell.mjs'
import { podCommand } from './kube.mjs'

const execute = promisify(execFile)
const ssh = '/usr/bin/ssh'
const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const configError = '无法读取 SSH 配置，请在终端用 ssh -G 检查主机别名和配置文件。'
const changed = 'SSH 配置已更改。请确认其他会话已结束，再从终端重建共享连接并刷新。'
export async function route(h) {
  const args = h.port ? ['-p', h.port] : []
  const { stdout } = await execute(ssh, ['-G', '-T', ...args, '--', h.target], {
    timeout: 4000,
  }).catch(() => {
    throw Error(configError)
  })
  const value = (key) =>
    stdout
      .split('\n')
      .find((s) => s.startsWith(key + ' '))
      ?.slice(key.length + 1)
  const socket = value('controlpath')
  const shared = socket?.startsWith('/') && Buffer.byteLength(socket) <= 102 && !socket.includes('%')
  const proxy = value('proxycommand')
  const jump = value('proxyjump')
  const method = proxy && proxy !== 'none' ? 'ProxyCommand'
    : jump && jump !== 'none' ? 'ProxyJump' : 'direct'
  const endpoint = [value('user'), value('hostname') || h.target, value('port') || h.port]
  const fingerprint = digest([...endpoint, proxy, jump])
  // Keep existing direct sockets. Never reuse a private socket across proxy changes.
  const parts = [h.target, h.port, value('user'), value('hostname'), value('port')]
  if (method !== 'direct') parts.push(fingerprint)
  const hash = digest(parts).slice(0, 20)
  const path = shared ? socket : join(dir, 'mux-' + hash)
  if (Buffer.byteLength(path) > 102) throw Error('SSH 套接字路径过长')
  return {
    host: h,
    args,
    path,
    shared: Boolean(shared),
    method,
    fingerprint,
    detachProxy: Boolean(h.detachProxy && method === 'ProxyCommand'),
  }
}
// OpenSSH -O check proves liveness, not which route the master originally used.
// Bind the first observed configuration to this socket, across CLI and worker processes.
function verifySharedRoute(r, socket) {
  const folder = join(dir, 'ssh-routes')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const key = digest([r.path, socket.dev, socket.ino, socket.birthtimeMs])
  const file = join(folder, key)
  try {
    writeFileSync(file, r.fingerprint, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (readFileSync(file, 'utf8') !== r.fingerprint) throw Error(changed)
  }
}
export async function connected(r) {
  if (!existsSync(r.path)) return false
  try {
    const before = statSync(r.path)
    await execute(ssh, ['-F', '/dev/null', '-S', r.path, '-O', 'check', '--', r.host.target], {
      timeout: 2000,
    })
    const after = statSync(r.path)
    if (before.ino !== after.ino || before.dev !== after.dev) throw Error('SSH 连接已变化，请刷新。')
    if (r.shared) verifySharedRoute(r, after)
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || typeof error.code === 'number' || error.killed) return false
    throw error
  }
}
export async function overview(rows = readRegistry(), targets = rows) {
  const hosts = [...new Set(targets.map((t) => lookup(t.name, rows).host))]
  const states = new Map()
  async function checkNext() {
    while (hosts.length) {
      const h = hosts.shift()
      const state = { active: false }
      states.set(h.name, state)
      try {
        const r = await route(h)
        state.method = r.method
        state.shared = r.shared
        state.active = await connected(r)
        if (!state.active && existsSync(r.path)) state.notice = 'SSH 主连接无响应，请重新登录。'
      } catch (e) {
        state.issue = e.message
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, checkNext))
  return targets.map((t) => ({ ...t, ...states.get(lookup(t.name, rows).host.name) }))
}

// Operations after login can only use the checked master. Never start a second
// authentication implicitly if it disappears in the middle of an operation.
export function sessionArgs(r, tty, command) {
  return [
    '-F',
    '/dev/null',
    '-o',
    'ControlMaster=no',
    '-o',
    'ProxyCommand=false',
    '-o',
    'BatchMode=yes',
    '-S',
    r.path,
    tty ? '-tt' : '-T',
    '--',
    r.host.target,
    command,
  ]
}
export function command(item, argv, shell = false) {
  if (item.kind === 'cluster') throw Error('请指定 Pod 和容器')
  if (!shell && (!argv.length || !argv[0])) throw Error('未指定远程命令')
  const cd = item.cwd ? 'cd ' + quote(item.cwd) + ' && ' : ''
  const body = cd + (shell ? 'exec "${SHELL:-/bin/sh}" -i' : 'exec ' + line(argv))
  if (item.kind === 'pod')
    return podCommand(item, !shell && !item.cwd ? argv : ['sh', '-c', body], shell)
  if (item.parent) {
    if (!validContainer(item.container)) throw Error('容器名不合法')
    return line(['docker', 'exec', shell ? '-it' : '-i', item.container, 'sh', '-c', body])
  }
  return shell && !item.cwd ? '' : line(['sh', '-c', body])
}
function remoteError(message, reason) {
  return Object.assign(new Error(message), { reason })
}
function commandFailureReason(text, code) {
  const lower = text.toLowerCase()
  if (/permission denied|operation not permitted|未授权|拒绝访问/.test(lower))
    return 'permission_denied'
  if (
    code === 127 ||
    /command not found|no such file or directory|not found|未找到/.test(lower)
  )
    return 'not_found'
  if (/unsupported|not supported|unknown option|invalid option|不支持|未知选项/.test(lower))
    return 'unsupported'
  return 'source_unavailable'
}
export async function capture(r, cmd, signal) {
  if (!(await connected(r))) throw Error('请先打开终端完成登录，再刷新连接')
  const frame = framed(cmd)
  let stdout, stderr
  try {
    const pending = execute(ssh, sessionArgs(r, false, frame.script), {
      timeout: 12000,
      signal,
      encoding: 'buffer',
      maxBuffer: 512 * 1024,
    })
    pending.child.stdin?.end()
    const result = await pending
    stdout = result.stdout
    stderr = result.stderr.toString().trim()
  } catch (e) {
    throw remoteError(
      e.killed
        ? '远端响应超时，请检查连接'
        : e.stderr?.toString().trim().slice(-350) ||
            (e.code === 'ABORT_ERR' ? '操作已取消' : 'SSH 通道异常，请刷新连接'),
      e.killed || e.code === 'ETIMEDOUT' ? 'timeout' : 'transport_error',
    )
  }
  const { code, body } = frame.decode(stdout)
  const output = body.toString().trim()
  if (code !== 0) {
    const detail = (stderr || output).slice(-350)
    throw remoteError('远端退出码 ' + code + ' ' + detail, commandFailureReason(detail, code))
  }
  return output
}
export async function executeRemote(r, cmd) {
  const frame = framed(cmd)
  const child = spawn(ssh, sessionArgs(r, false, frame.script), {
    stdio: ['inherit', 'pipe', 'inherit'],
  })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? 255))
  })
  const stream = pipeline(child.stdout, frame.stream, process.stdout, { end: false })
  const [code] = await Promise.all([exited, stream])
  return code || frame.stream.code
}
function loginFailure(message, method) {
  if (/host key verification failed|host identification has changed/i.test(message))
    return '主机密钥验证失败，请先核对服务器身份。'
  if (/bad configuration|bad owner or permissions|bad configuration option/i.test(message))
    return configError
  if (/permission denied|authentication failed|too many authentication failures/i.test(message))
    return 'SSH 认证失败，请检查账号、密钥或多因素认证。'
  if (method !== 'direct') return '代理连接失败，请检查跳板机、代理程序和认证状态。'
  return 'SSH 连接失败，请检查主机地址、端口和网络。'
}
export function interactive(args, detached = false, loginMethod = null) {
  return new Promise((resolve, reject) => {
    const stdio = loginMethod ? ['inherit', 'inherit', 'pipe'] : 'inherit'
    const child = spawn(ssh, args, { stdio, detached })
    let tail = ''
    child.stderr?.on('data', (data) => {
      process.stderr.write(data)
      tail = (tail + data).slice(-4096)
    })
    child.once('error', reject)
    // A background proxy can hold stderr open after ssh -f exits.
    child.once('exit', (code, signal) => {
      child.stderr?.unref()
      if (loginMethod && code) reject(Error(loginFailure(tail, loginMethod)))
      else resolve(code ?? (signal === 'SIGINT' ? 130 : 1))
    })
  })
}
export async function connect(r) {
  if (await connected(r)) return
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const lock = join(dir, 'login.lock')
  // Only serialize new logins. Existing channels and jobs stay independent.
  const start = Date.now()
  while (true) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (Date.now() - start > 90000) throw Error('仍有其他登录等待确认，请检查已打开的终端')
      try {
        const pid = Number(readFileSync(lock, 'utf8'))
        if (pid > 1) process.kill(pid, 0)
        else if (Date.now() - statSync(lock).mtimeMs > 5000)
          throw Object.assign(Error(), { code: 'ESRCH' })
      } catch (err) {
        if (err.code === 'ESRCH') {
          try {
            unlinkSync(lock)
          } catch {}
        }
      }
      await new Promise((done) => setTimeout(done, 500))
    }
  }
  try {
    if (await connected(r)) return
    // ssh -f detaches after starting ProxyCommand. Optionally put the proxy in
    // its own session too so closing the login PTY doesn't take it down.
    const code = await interactive(
      [
        '-o',
        'ControlMaster=auto',
        '-o',
        'ControlPersist=8h',
        '-S',
        r.path,
        '-o',
        'ServerAliveInterval=30',
        '-o',
        'ServerAliveCountMax=3',
        '-o',
        'ConnectTimeout=45',
        ...r.args,
        '-fN',
        '--',
        r.host.target,
      ],
      r.detachProxy,
      r.method,
    )
    if (code || !(await connected(r))) throw Error('SSH 主连接未建立或已断开，请重新登录。')
  } finally {
    unlinkSync(lock)
  }
}
export async function disconnect(r) {
  if (r.shared) throw Error('该连接由系统共享，插件不会关闭它。可在终端输入 exit 结束当前会话。')
  if (await connected(r))
    await execute(ssh, ['-F', '/dev/null', '-S', r.path, '-O', 'exit', '--', r.host.target], {
      timeout: 3000,
    })
}

// A gateway PTY request may start a host login shell and ignore its command.
// Allocate the PTY on Linux instead, so a Docker shell always enters Docker.
export async function openShell(r, item) {
  if (!item.parent && !item.cwd) {
    const args = sessionArgs(r, true, '')
    args.pop()
    return interactive(args)
  }
  const width = process.stdout.columns || 100
  const height = process.stdout.rows || 32
  const ttyCmd = 'stty cols ' + width + ' rows ' + height + '; ' + command(item, [], true)
  const plain = command(item, ['sh', '-i'])
  const script =
    'if command -v script >/dev/null && script --version 2>/dev/null | grep -q util-linux; then ' +
    'exec ' +
    line(['env', 'TERM=xterm-256color', 'script', '-qec', ttyCmd, '/dev/null']) +
    '; else echo "没有 util-linux script，使用基本 shell" >&2; ' +
    plain +
    '; fi'
  const raw = process.stdin.isTTY && !process.stdin.isRaw
  try {
    if (raw) process.stdin.setRawMode(true)
    return await interactive(sessionArgs(r, false, script))
  } finally {
    if (raw) process.stdin.setRawMode(false)
  }
}
