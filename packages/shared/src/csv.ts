// Writing CSV files that open safely in a spreadsheet (ADR 0026).

/**
 * Spreadsheets run a cell that starts with one of these as a formula, also when it came
 * from someone else's file. A leading apostrophe makes it text.
 */
const FORMULA_START = /^[=+\-@\t\r]/;

function cell(text: string): string {
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return /[",;\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** Lines of cells as CSV text (RFC 4180). */
export function toCsv(lines: readonly (readonly string[])[]): string {
  return lines.map((line) => `${line.map(cell).join(',')}\r\n`).join('');
}
