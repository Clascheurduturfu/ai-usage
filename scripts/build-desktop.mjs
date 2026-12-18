import { spawn } from 'node:child_process'
import path from 'node:path'
import { buildEnvironment } from './build-env.mjs'

const args = process.argv.slice(2)
const hasConfig = args.some(a => a === '--config' || a === '-c' || a.startsWith('--config='))
if (!hasConfig && process.platform === 'linux') args.push('--config', 'src-tauri/tauri.linux.conf.json')
if (!hasConfig && process.platform === 'darwin') args.push('--config', 'src-tauri/tauri.macos.conf.json')

const child = spawn(process.execPath, [path.resolve('node_modules/@tauri-apps/cli/tauri.js'), 'build', ...args], { env: buildEnvironment(), stdio: 'inherit' })
child.on('error', error => { console.error(error.message); process.exitCode = 1 })
child.on('exit', code => { process.exitCode = code ?? 1 })
