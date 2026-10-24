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

export const config = {
  port: parseInt(process.env.PORT ?? '3001', 10),

  indstocks: {
    accessToken: process.env.INDSTOCKS_TOKEN ?? '',
    tokenIssuedAt: Number(process.env.INDSTOCKS_TOKEN_ISSUED_AT ?? 0),
    totp: {
      clientId: process.env.INDSTOCKS_TOTP_CLIENT_ID ?? '',
      mpin: process.env.INDSTOCKS_TOTP_MPIN ?? '',
      secret: process.env.INDSTOCKS_TOTP_SECRET ?? '',
    },
    baseUrl: 'https://api.indstocks.com',
  },
}
