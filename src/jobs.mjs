import { randomUUID } from 'node:crypto'
import { line, quote } from './shell.mjs'

function prefix(key) {
  if (key !== undefined && !/^[0-9a-f]{64}$/.test(key)) throw Error('无效任务范围')
  return 'umask 077; base="$HOME/.local/state/remote-fleet/jobs' + (key ? '/' + key : '') + '"; '
}
export function launch(argv, key, label = '') {
  if (!argv.length || !argv[0]) throw Error('需要后台任务命令')
  if (typeof label !== 'string' || !/^[\p{L}\p{N} ._-]{0,64}$/u.test(label))
    throw Error('任务名最多 64 个字符，可包含字母、数字、空格和 . _ -')
  const id = 'j-' + randomUUID().slice(0, 12)
  const wrapper =
    '"$@"; result=$?; printf "%s\\n" "$result" > "$JOB_DIR/result.tmp" && mv "$JOB_DIR/result.tmp" "$JOB_DIR/result"'
  const script =
    prefix(key) +
    'command -v nohup >/dev/null || exit 127; ' +
    'JOB_DIR="$base/' +
    id +
    '"; export JOB_DIR; mkdir -p "$base" && mkdir "$JOB_DIR" || exit 1; ' +
    'printf "%s" ' +
    quote(label) +
    ' > "$JOB_DIR/label" || exit 1; ' +
    'nohup sh -c ' +
    quote(wrapper) +
    ' worker ' +
    line(argv) +
    ' </dev/null > "$JOB_DIR/output" 2>&1 & ' +
    'echo $! > "$JOB_DIR/pid"; echo ' +
    id
  return ['sh', '-c', script]
}
export function scopedJobs(key) {
  return [
    'sh',
    '-c',
    prefix(key) +
      'for d in "$base"/j-*; do [ -f "$d/pid" ] || continue; ' +
      'if [ -f "$d/result" ]; then status="exit=$(cat "$d/result")"; ' +
      'elif kill -0 "$(cat "$d/pid")" 2>/dev/null; then status=running; else status=unknown; fi; ' +
      'printf "%s %s %s %s\\n" "$(date -r "$d/pid" "+%Y-%m-%d %H:%M:%S" 2>/dev/null || echo -)" "$(basename "$d")" "$status" "$(cat "$d/label" 2>/dev/null)"; done | sort -r | head -50',
  ]
}
export const jobs = scopedJobs()
export function logs(id, key) {
  if (typeof id !== 'string' || !/^j-[0-9a-f]{8}-[0-9a-f]{3}$/.test(id)) throw Error('无效的任务 ID')
  return [
    'sh',
    '-c',
    prefix(key) +
      'f="$base/' +
      id +
      '/output"; [ -r "$f" ] || { echo "未找到此目标的任务日志" >&2; exit 1; }; tail -n 80 "$f" | tail -c 16384',
  ]
}
