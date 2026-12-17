import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  cpSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('setup works in a disposable installation and never replaces existing files', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'gpu-roost-'))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const root = join(home, 'Library/Application Support/orca/plugins/local.remote-fleet')
  const hash = 'a'.repeat(64)
  const folder = join(root, hash)
  mkdirSync(folder, { recursive: true })
  for (const file of ['src', 'bin', 'skills', 'orca-plugin.json'])
    cpSync(new URL('../' + file, import.meta.url), join(folder, file), { recursive: true })
  writeFileSync(join(root, 'current'), hash)
  const run = (key) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import {registerSetup} from './src/setup.mjs'
    const methods={}
    registerSetup({panels:{handle:(name,fn)=>methods[name]=fn}})
    const k=process.env.TEST_KEY
    console.log(JSON.stringify(k==='probe'?methods['setup.probe']():k==='status'?methods['setup.status']():methods['setup.install']({key:k})))
  `,
        ],
        {
          cwd: folder,
          env: { HOME: home, TEST_KEY: key, PATH: join(home, '.local/bin') + ':/usr/bin:/bin' },
          stdio: 'pipe',
        },
      ),
    )
  assert.equal(run('status').files.cli, 'missing')
  assert.equal(run('cli').onPath, true)
  assert.equal(run('cli').files.cli, 'installed')
  assert.ok(run('probe').count >= 6)
  assert.equal(run('codex').files.codex, 'installed')
  assert.equal(run('claude').files.claude, 'installed')
  const file = join(home, '.agents/skills/gpu-roost/SKILL.md')
  writeFileSync(file, 'user edits')
  assert.equal(run('codex').files.codex, 'conflict')
  assert.equal(readFileSync(file, 'utf8'), 'user edits')
  const cli = join(home, '.local/bin/oremote')
  rmSync(cli)
  symlinkSync(file, cli)
  assert.equal(run('cli').files.cli, 'conflict')
  assert.throws(() => run('probe'))
  assert.throws(() => run('../other'))
})
