import { randomBytes } from 'node:crypto'
import { Transform } from 'node:stream'

// Some SSH gateways return 0 for every remote command and merge stderr
// into stdout. Keep only a short, per-invocation trailer out of the byte stream.
export function framed(command) {
  const nonce = randomBytes(16).toString('hex')
  const prefix = Buffer.from('\x1e' + nonce + '=')
  const length = prefix.length + 4
  const script = command + "; printf '\\036" + nonce + '=%03d\\037\' "$?"'
  function decode(buf) {
    const tail = buf.subarray(-length)
    const code = tail.subarray(prefix.length, -1).toString('latin1')
    if (
      !tail.subarray(0, prefix.length).equals(prefix) ||
      tail.at(-1) !== 31 ||
      !/^\d{3}$/.test(code) ||
      +code > 255
    )
      throw Error('没有收到远端退出码，连接可能中断。请先检查任务状态，不要自动重跑。')
    return { body: buf.subarray(0, -length), code: +code }
  }
  let rest = Buffer.alloc(0)
  const stream = new Transform({
    transform(chunk, _, done) {
      const bytes = Buffer.concat([rest, chunk])
      const n = Math.max(0, bytes.length - length)
      if (n) this.push(bytes.subarray(0, n))
      rest = Buffer.from(bytes.subarray(n))
      done()
    },
    flush(done) {
      try {
        this.code = decode(rest).code
        done()
      } catch (e) {
        this.push(rest)
        done(e)
      }
    },
  })
  return { script, decode, stream }
}
