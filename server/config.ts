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
    baseUrl: 'https://api.indstocks.com',
  },
}
