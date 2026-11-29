import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const webapp = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const androidAssets = resolve(webapp, '..', 'androidapp', 'app', 'src', 'main', 'assets')
const isWindows = process.platform === 'win32'
const npmCli = process.env.npm_execpath
const command = npmCli ? process.execPath : isWindows ? 'npm.cmd' : 'npm'
const args = npmCli ? [npmCli, 'run', 'build'] : ['run', 'build']

const build = spawnSync(command, args, {
  cwd: webapp,
  env: { ...process.env, VITE_ANDROID_BUILD: 'true' },
  shell: isWindows && !npmCli,
  stdio: 'inherit',
})

if (build.error) throw build.error
if (build.status !== 0) process.exit(build.status ?? 1)

rmSync(androidAssets, { recursive: true, force: true })
mkdirSync(androidAssets, { recursive: true })
cpSync(resolve(webapp, 'dist'), androidAssets, { recursive: true })
