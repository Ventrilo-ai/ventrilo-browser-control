// File and storage sizes in the decimal units people see in their file browser.

export const bytesPerGigabyte = 1_000_000_000;

/** A size such as "52 KB" or "1.5 MB". */
export function byteSize(value: number): string {
  const format = (number: number, unit: string) =>
    `${number.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
  if (value >= bytesPerGigabyte) return format(value / bytesPerGigabyte, 'GB');
  if (value >= 1e6) return format(value / 1e6, 'MB');
  if (value >= 1e3) return format(value / 1e3, 'KB');
  return format(value, 'B');
}
