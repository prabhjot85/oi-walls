import { spawn } from 'node:child_process'

const commands = [
  ['UI', ['node_modules/vite/bin/vite.js']],
  ['Hedgewall API (watch mode)', ['--watch', '--import', 'tsx', 'server/index.ts']],
]

const children = commands.map(([name, args]) => {
  const child = spawn(process.execPath, args, { stdio: 'inherit', env: process.env })
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`${name} exited with code ${code}`)
  })
  return child
})

function stop() {
  for (const child of children) child.kill('SIGTERM')
}

process.on('SIGINT', stop)
process.on('SIGTERM', stop)
