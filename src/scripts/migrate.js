import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnvironment } from '#config/config.js'
import { worktreeDatabaseMarker } from '#config/worktree-database.js'

const env = loadEnvironment({ dotEnvPath: join(process.cwd(), '.env'), databaseCommand: 'migration' })
const args = process.argv.slice(2)
if (env[worktreeDatabaseMarker]) {
  const targetOption = /^--(?:driver|host|port|database|username|password|ssl|config)(?:=|$)/
  const shortOption = /^-[^-]/
  if (args.some(arg => targetOption.test(arg) || (shortOption.test(arg) && !['-v', '-?'].includes(arg)))) {
    throw new Error('Do not override the connection or config for a managed worktree migration. Use long option names.')
  }
  if (!args.includes('--no-config')) args.push('--no-config')
}
const cli = fileURLToPath(new URL('../../node_modules/postgrator-cli/index.js', import.meta.url))
const child = spawn(process.execPath, [cli, ...args], { env, stdio: 'inherit' })
child.on('error', error => {
  console.error('Could not start Postgrator:', error)
  process.exitCode = 1
})
child.on('close', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)
})
