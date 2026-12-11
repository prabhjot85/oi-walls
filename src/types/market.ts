export const INDEX_SYMBOLS = ['NIFTY', 'BANKNIFTY', 'SENSEX'] as const
export type IndexSymbol = typeof INDEX_SYMBOLS[number]
export const MULTI_INDEX_CAPTURE_START_DATE = '2026-10-23'

export const STOCK_SYMBOLS = ['RELIANCE', 'SBIN', 'HDFCBANK', 'BSE', 'INFY', 'ADANIENT', 'ITC', 'LAURUSLABS'] as const
export type StockSymbol = typeof STOCK_SYMBOLS[number]
export const COMMODITY_SYMBOLS = ['GOLD', 'SILVER', 'CRUDEOIL'] as const
export type CommoditySymbol = typeof COMMODITY_SYMBOLS[number]
export type InstrumentSymbol = IndexSymbol | StockSymbol | CommoditySymbol
export const FLOW_INSTRUMENT_SYMBOLS = [...INDEX_SYMBOLS, ...STOCK_SYMBOLS] as const

export const INDEX_LABELS: Record<IndexSymbol, string> = {
  NIFTY: 'NIFTY 50',
  BANKNIFTY: 'BANK NIFTY',
  SENSEX: 'SENSEX',
}

export const INSTRUMENT_LABELS: Record<InstrumentSymbol, string> = {
  ...INDEX_LABELS,
  RELIANCE: 'Reliance',
  SBIN: 'SBI',
  HDFCBANK: 'HDFC Bank',
  BSE: 'BSE Ltd',
  INFY: 'Infosys',
  ADANIENT: 'Adani Enterprises',
  ITC: 'ITC',
  LAURUSLABS: 'Laurus Labs',
  GOLD: 'Gold · MCX',
  SILVER: 'Silver · MCX',
  CRUDEOIL: 'Crude Oil · MCX',
}

export function isIndexSymbol(value: unknown): value is IndexSymbol {
  return typeof value === 'string' && (INDEX_SYMBOLS as readonly string[]).includes(value)
}

export function isInstrumentSymbol(value: unknown): value is InstrumentSymbol {
  return typeof value === 'string' && ([...FLOW_INSTRUMENT_SYMBOLS, ...COMMODITY_SYMBOLS] as readonly string[]).includes(value)
}

export function isCommoditySymbol(value: unknown): value is CommoditySymbol {
  return typeof value === 'string' && (COMMODITY_SYMBOLS as readonly string[]).includes(value)
}
