import type { OIClass } from '../types/options'

export const OI_CLASS_LABEL: Record<OIClass, string> = {
  long_buildup: 'Long buildup',
  short_buildup: 'Short buildup',
  short_cover: 'Short cover',
  long_unwind: 'Long unwind',
  unclassified: 'Unclassified',
  no_change: 'No change',
}

export const OI_CLASS_COLOR: Record<OIClass, string> = {
  long_buildup: '#3b82f6',   // blue
  short_buildup: '#f97316',  // orange
  short_cover: '#22d3ee',    // cyan
  long_unwind: '#a78bfa',    // purple
  unclassified: '#64748b',  // gray-blue
  no_change: '#374151',      // gray
}
