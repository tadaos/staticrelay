import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/** Paths compare without case where the file system ignores it (Windows). */
const keyOf = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path);

/** Whether two canonical paths name the same place. */
export const samePath = (a: string, b: string): boolean => keyOf(a) === keyOf(b);

/** Whether canonical `inner` is `outer` or under it. */
export function within(inner: string, outer: string): boolean {
  const rest = relative(keyOf(outer), keyOf(inner));
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
}

/**
 * The canonical form of an existing folder: absolute, with links and junctions
 * resolved and the case the disk has. Throws, saying why, when it is not one.
 */
export function canonicalDir(path: string, what = 'folder'): string {
  const absolute = resolve(path);
  let real: string;
  try {
    real = realpathSync.native(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === 'ENOENT' ? `${what} ${JSON.stringify(absolute)} does not exist` : `${what} ${JSON.stringify(absolute)} cannot be read (${code ?? 'error'})`);
  }
  if (!statSync(real).isDirectory()) throw new Error(`${what} ${JSON.stringify(absolute)} is not a folder`);
  return real;
}

/** `canonicalDir`, or the path made absolute when it is not an existing folder. */
export function canonicalOrAbsolute(path: string): string {
  try {
    return canonicalDir(path);
  } catch {
    return resolve(path);
  }
}

/** Whether `path` is an existing folder right now. */
export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The files under `dir` (relative to the checkout, with "/"), folders walked, links not followed; at most `max`. */
function filesUnder(dir: string, relativeTo: string, max = 10_000): string[] {
  const found: string[] = [];
  const walk = (at: string, rel: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (found.length >= max) return;
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(at, entry.name), path);
      else found.push(path);
    }
  };
  walk(dir, relativeTo);
  return found;
}

/**
 * Why files of a checkout at `root` cannot be put as a checkpoint has them,
 * safely, before anything is written; undefined when they can. `written` are
 * the paths (relative, with "/") that will hold a file, `deleted` those that go.
 * Refused: a path that is not plain, a folder on the way that is a link or a
 * junction (nothing is written through one), a file that stays where a folder
 * is needed, a folder that keeps files (ignored ones, say) where a file is to
 * be, and, where names ignore case, two names that differ only in case.
 */
export function restoreConflict(root: string, written: string[], deleted: string[]): string | undefined {
  const caseless = process.platform === 'win32' || process.platform === 'darwin';
  const gone = new Set(deleted);
  for (const path of [...written, ...deleted]) {
    const parts = path.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..')) return `${JSON.stringify(path)} is not a plain path inside the checkout`;
    let at = root;
    for (let i = 0; i < parts.length - 1; i++) {
      at = join(at, parts[i]!);
      let stat;
      try {
        stat = lstatSync(at);
      } catch {
        break;
      }
      const prefix = parts.slice(0, i + 1).join('/');
      if (stat.isSymbolicLink()) return `${prefix} is a link or a junction; nothing is written through one`;
      if (!stat.isDirectory() && !gone.has(prefix)) return `${prefix} is a file that stays where the checkpoint has a folder`;
    }
  }
  const names = new Map<string, string>();
  for (const path of written) {
    const parts = path.split('/');
    if (caseless) {
      const other = names.get(path.toLowerCase());
      if (other !== undefined && other !== path) return `${path} and ${other} differ only in case`;
      names.set(path.toLowerCase(), path);
      const name = parts.at(-1)!;
      let siblings: string[] = [];
      try {
        siblings = readdirSync(join(root, ...parts.slice(0, -1)));
      } catch {
        // A folder still to be made.
      }
      const clash = siblings.find((sibling) => sibling !== name && sibling.toLowerCase() === name.toLowerCase());
      if (clash) return `${path} differs only in case from ${[...parts.slice(0, -1), clash].join('/')}, which is there`;
    }
    const full = join(root, ...parts);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      const left = filesUnder(full, path).find((file) => !gone.has(file));
      if (left !== undefined) return `${path} is a folder with files the checkpoint does not cover (${left}, an ignored one perhaps)`;
    }
  }
  return undefined;
}
