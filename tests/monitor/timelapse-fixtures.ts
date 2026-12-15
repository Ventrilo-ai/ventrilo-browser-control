import type { HistoryEntry } from '../../src/monitor/index.ts';

export function historyEntry(
  step: number,
  fields: Partial<HistoryEntry> = {},
): HistoryEntry {
  return {
    id: `00000000-0000-4000-8000-${String(step).padStart(12, '0')}`,
    thread: 'main',
    browser: '00000000-0000-4000-8000-000000000000',
    operation: 'click',
    caption_title: null,
    caption: null,
    attached_file: null,
    status: 'completed',
    action: null,
    view: null,
    observedAt: 1_700_000_000_000 + step * 5000,
    title: `Page ${String(step)}`,
    url: 'https://www.example.com/app',
    file_name: null,
    sha256: null,
    bytes: 1200,
    ...fields,
  };
}
