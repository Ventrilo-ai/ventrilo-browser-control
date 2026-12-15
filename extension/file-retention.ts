import { retentionMs } from '../src/monitor/index.ts';

/** A newer file may not have reached the account's records yet. */
const publicationGraceMs = 10 * 60 * 1000;

/** The local file operations retention needs; bytes are never read. */
export interface RetainedFiles {
  list(): Promise<
    readonly {
      readonly file_id: string;
      readonly stored_at: number;
      readonly owner: string;
    }[]
  >;
  remove(fileIds: readonly string[]): Promise<void>;
}
/** The connected account, and its answer to which files it no longer records. */
export interface RetentionAccount {
  /** The name files stored under this account carry. */
  readonly owner: string;
  /** How many files one question may name. */
  readonly limit: number;
  forgotten(fileIds: readonly string[]): Promise<readonly string[]>;
}

/**
 * Delete this profile's files past the retention period, then those the
 * connected account no longer records. Only files stored under that account
 * are asked about: another account has no record of them and would name them
 * all. Without a connection only age applies. A failure deletes nothing
 * further; the next sweep starts over.
 */
export async function sweepLocalFiles(
  files: RetainedFiles,
  now: number,
  account: RetentionAccount | null,
): Promise<void> {
  const stored = await files.list();
  const expired = stored.filter((file) => file.stored_at < now - retentionMs);
  await files.remove(expired.map((file) => file.file_id));
  if (account === null) return;
  const settled = stored
    .filter(
      (file) =>
        file.owner === account.owner &&
        file.stored_at >= now - retentionMs &&
        file.stored_at < now - publicationGraceMs,
    )
    .map((file) => file.file_id);
  for (let offset = 0; offset < settled.length; offset += account.limit) {
    const asked = settled.slice(offset, offset + account.limit);
    const named = await account.forgotten(asked);
    if (named.some((id) => !asked.includes(id)))
      throw new Error(
        'The account named a file this profile did not ask about.',
      );
    await files.remove(named);
  }
}
