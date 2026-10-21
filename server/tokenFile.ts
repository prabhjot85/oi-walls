import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** Persist the provider token without exposing it to browser storage or API responses. */
export function saveIndstocksToken(token: string): void {
  const path = resolve('.env.local')
  let contents = ''
  try {
    contents = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const line = `INDSTOCKS_TOKEN=${JSON.stringify(token)}`
  const tokenLine = /^\s*INDSTOCKS_TOKEN\s*=.*$/m
  contents = tokenLine.test(contents)
    ? contents.replace(tokenLine, line)
    : `${contents}${contents && !contents.endsWith('\n') ? '\n' : ''}${line}\n`

  writeFileSync(path, contents, { encoding: 'utf8', mode: 0o600 })
  chmodSync(path, 0o600)
}
