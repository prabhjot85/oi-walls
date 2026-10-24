import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** Persist the provider token without exposing it to browser storage or API responses. */
export function saveIndstocksToken(token: string): void {
  saveEnvValues({ INDSTOCKS_TOKEN: token, INDSTOCKS_TOKEN_ISSUED_AT: String(Date.now()) })
}

/** Save TOTP credentials and token metadata only in the private local env file. */
export function saveIndstocksTotp(values: { clientId: string; mpin: string; secret: string; token: string; issuedAt: number }): void {
  saveEnvValues({
    INDSTOCKS_TOTP_CLIENT_ID: values.clientId,
    INDSTOCKS_TOTP_MPIN: values.mpin,
    INDSTOCKS_TOTP_SECRET: values.secret,
    INDSTOCKS_TOKEN: values.token,
    INDSTOCKS_TOKEN_ISSUED_AT: String(values.issuedAt),
  })
}

function saveEnvValues(values: Record<string, string>): void {
  const path = resolve('.env.local')
  let contents = ''
  try {
    contents = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${JSON.stringify(value)}`
    const keyLine = new RegExp(`^\\s*${key}\\s*=.*$`, 'm')
    contents = keyLine.test(contents)
      ? contents.replace(keyLine, line)
      : `${contents}${contents && !contents.endsWith('\n') ? '\n' : ''}${line}\n`
  }

  writeFileSync(path, contents, { encoding: 'utf8', mode: 0o600 })
  chmodSync(path, 0o600)
}
