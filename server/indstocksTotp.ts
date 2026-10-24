import { createHmac } from 'node:crypto'

/** Generate a six-digit SHA-1 TOTP (RFC 6238), using a Base32 seed. */
export function makeTotp(secret: string, now = Date.now()): string {
  const normalized = secret.toUpperCase().replace(/[\s=-]/g, '')
  if (!/^[A-Z2-7]+$/.test(normalized)) throw new Error('Enter a valid Base32 TOTP secret.')

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const char of normalized) bits += alphabet.indexOf(char).toString(2).padStart(5, '0')
  const bytes = new Uint8Array(Math.floor(bits.length / 8))
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2)

  const counter = BigInt(Math.floor(now / 30_000))
  const counterBytes = Buffer.alloc(8)
  counterBytes.writeBigUInt64BE(counter)
  const digest = createHmac('sha1', bytes).update(counterBytes).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff)
  return String(binary % 1_000_000).padStart(6, '0')
}
