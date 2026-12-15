/** Convert an Excel serial to a calendar date (supported through 9999-12-31).
 * Serial 60 in the 1900 system is the nonexistent 29 February 1900. */
export function excelDate(value: number, date1904 = false): string | null {
  if (!Number.isFinite(value) || value < (date1904 ? 0 : 1) || value >= (date1904 ? 2957004 : 2958466)) return null;
  const day = Math.floor(value);
  if (!date1904 && day === 60) return null;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const date = new Date(epoch + (date1904 || day < 60 ? day : day - 1) * 86400000);
  return `${String(date.getUTCDate()).padStart(2, '0')}.${String(date.getUTCMonth() + 1).padStart(2, '0')}.${date.getUTCFullYear()}`;
}

export function isExcelDateText(value: string): boolean {
  return /^\d{5,}(?:\.\d+)?$/.test(value.trim());
}

export function excelDateText(value: string, date1904 = false): string | null {
  return isExcelDateText(value) ? excelDate(Number(value.trim()), date1904) : null;
}

/** Historic stored numeric start dates have no calendar metadata: assume 1900. */
export function formatStartDate(value: string): string {
  const trimmed = (value || '').trim();
  if (/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?$/i.test(trimmed) || /^0x[\da-f]+$/i.test(trimmed)) {
    // Historic strings have no epoch metadata; assume 1900 only for serials.
    return excelDateText(trimmed) ?? value;
  }
  if (!trimmed || trimmed === '—') return '—';
  // Recognise complete calendar dates only; malformed tails must stay visible.
  const match = trimmed.match(/^(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}))(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i);
  if (!match) return value;
  const year = Number(match[1] ?? match[6]);
  const month = Number(match[2] ?? match[5]);
  const day = Number(match[3] ?? match[4]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      (match[7] && (+match[7] > 23 || +match[8] > 59 || (match[9] && +match[9] > 59))) ||
      (match[10] && match[10].toUpperCase() !== 'Z' && (+match[10].slice(1, 3) > 23 || +match[10].slice(-2) > 59))) return value;
  return `${String(day).padStart(2, '0')}.${String(month).padStart(2, '0')}.${String(year).padStart(4, '0')}`;
}

/**
 * Format a date string to DD.MM.YYYY
 * Handles various input formats: ISO, Russian locale, etc.
 */
export function formatDate(dateStr: string): string {
  if (!dateStr || dateStr === '—') return '—';

  // Try parsing as ISO date (YYYY-MM-DD)
  const isoMatch = dateStr.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (isoMatch) {
    const day = isoMatch[3].padStart(2, '0');
    const month = isoMatch[2].padStart(2, '0');
    const year = isoMatch[1];
    return `${day}.${month}.${year}`;
  }

  // Try parsing as Russian date (DD.MM.YYYY or DD-MM-YYYY)
  const ruMatch = dateStr.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (ruMatch) {
    const day = ruMatch[1].padStart(2, '0');
    const month = ruMatch[2].padStart(2, '0');
    const year = ruMatch[3];
    return `${day}.${month}.${year}`;
  }

  // If it looks like a date string with time, try Date object
  const d = new Date(dateStr);
  if (!isNaN(d.getTime())) {
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    return `${day}.${month}.${year}`;
  }

  // Return as-is if we can't parse
  return dateStr;
}
