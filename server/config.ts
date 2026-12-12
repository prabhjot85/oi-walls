import dotenv from 'dotenv'

dotenv.config({ path: '.env.local' })
dotenv.config()

export type IndstocksAuthState = 'missing' | 'unverified' | 'valid' | 'invalid'
let indstocksAuthState: IndstocksAuthState = process.env.INDSTOCKS_TOKEN ? 'unverified' : 'missing'

export function setIndstocksAuthState(state: IndstocksAuthState): void {
  indstocksAuthState = state
}

export function getIndstocksAuthState(): IndstocksAuthState {
  return indstocksAuthState
}

const requestedPort = parseInt(process.env.PORT ?? '3000', 10)
const defaultAppPort = parseInt(process.env.DEFAULT_APP_PORT ?? '3000', 10)

export const config = {
  port: process.env.NGINX_PORT && process.env.PORT === process.env.NGINX_PORT
    ? (Number.isFinite(defaultAppPort) ? defaultAppPort : 3000)
    : (Number.isFinite(requestedPort) ? requestedPort : 3000),
  // MCX capture stays off until the provider publishes active option and futures contracts.
  mcxCaptureEnabled: process.env.MCX_CAPTURE_ENABLED === 'true',

  indstocks: {
    accessToken: process.env.INDSTOCKS_TOKEN ?? '',
    tokenIssuedAt: Number(process.env.INDSTOCKS_TOKEN_ISSUED_AT ?? 0),
    // Automatic token refresh is opt-in. A manually supplied broker token must
    // not be silently replaced unless the user explicitly enables TOTP refresh.
    autoRefreshTotp: process.env.INDSTOCKS_TOTP_AUTO_REFRESH === 'true',
    totp: {
      clientId: process.env.INDSTOCKS_TOTP_CLIENT_ID ?? '',
      mpin: process.env.INDSTOCKS_TOTP_MPIN ?? '',
      secret: process.env.INDSTOCKS_TOTP_SECRET ?? '',
    },
    baseUrl: 'https://api.indstocks.com',
  },
}
