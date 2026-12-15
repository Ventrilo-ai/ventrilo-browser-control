import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export interface WalkedFile {
  readonly rel: string;
  readonly full: string;
}

export interface WalkRegularFilesOptions {
  readonly label: string;
  readonly skipRootFiles?: ReadonlySet<string> | undefined;
  readonly skipDirs?: ReadonlySet<string> | undefined;
  readonly allowSymlink?:
    ((rel: string, full: string) => boolean | Promise<boolean>) | undefined;
}

function compareRel(left: WalkedFile, right: WalkedFile): number {
  if (left.rel < right.rel) return -1;
  if (left.rel > right.rel) return 1;
  return 0;
}

/**
 * Recursively list regular files under `rootDir` in deterministic code-unit
 * order. Follows a symlinked `rootDir` (e.g. macOS `/tmp` -> `/private/tmp`),
 * then fails closed on any symbolic link or non-regular entry inside the tree.
 */
export async function walkRegularFiles(
  rootDir: string,
  options: WalkRegularFilesOptions,
): Promise<readonly WalkedFile[]> {
  const rootInfo = await stat(rootDir);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Path for ${options.label} is not a directory: ${rootDir}`);
  }
  const files: WalkedFile[] = [];

  async function visit(currentDir: string, prefix: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        if (
          options.allowSymlink !== undefined &&
          (await options.allowSymlink(rel, full))
        ) {
          continue;
        }
        const kind =
          options.allowSymlink === undefined
            ? 'symbolic link'
            : 'unexpected symbolic link';
        throw new Error(`Refusing ${kind} in ${options.label}: ${rel}`);
      }
      if (prefix === '' && options.skipRootFiles?.has(entry.name) === true) {
        if (!entry.isFile()) {
          throw new Error(
            `Refusing non-regular file in ${options.label}: ${rel}`,
          );
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (options.skipDirs?.has(entry.name) === true) continue;
        await visit(full, rel);
      } else if (entry.isFile()) {
        files.push({ rel, full });
      } else {
        throw new Error(
          `Refusing non-regular file in ${options.label}: ${rel}`,
        );
      }
    }
  }

  await visit(rootDir, '');
  return files.sort(compareRel);
}
