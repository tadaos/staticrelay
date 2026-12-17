import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Paths compare without case where the file system ignores it (Windows). */
const keyOf = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path);

/** Whether two canonical paths name the same place. */
export const samePath = (a: string, b: string): boolean => keyOf(a) === keyOf(b);

/** Whether canonical `inner` is `outer` or under it. */
export function within(inner: string, outer: string): boolean {
  const rest = relative(keyOf(outer), keyOf(inner));
  // Out of it only through a whole ".." step: a folder named "..notes" is inside.
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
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

/** The most entries `restoreConflict` looks at under folders: past it, it refuses instead of guessing. */
export const MAX_CHECKED_ENTRIES = 200_000;

/**
 * The files under `dir` (relative to the checkout, with "/"), every one, folders
 * walked, links not followed; undefined past `budget.left` entries in all.
 */
function filesUnder(dir: string, relativeTo: string, budget: { left: number }): string[] | undefined {
  const found: string[] = [];
  const walk = (at: string, rel: string): boolean => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (--budget.left < 0) return false;
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!walk(join(at, entry.name), path)) return false;
      } else found.push(path);
    }
    return true;
  };
  return walk(dir, relativeTo) ? found : undefined;
}

/**
 * Why files of a checkout at `root` cannot be put as a checkpoint has them,
 * safely, before anything is written; undefined when they can. `written` are
 * the paths (relative, with "/") that will hold a file, `deleted` those that go.
 * Refused: a path that is not plain, a folder on the way that is a link or a
 * junction (nothing is written through one), a file that stays where a folder
 * is needed, a folder that keeps files (ignored ones, say) where a file is to
 * be, where names ignore case two names that differ only in case (at any level
 * of the path), and a file on disk at one of `added` (paths the starting
 * capture lacks): its content is in no copy, and would be lost.
 */
export function restoreConflict(
  root: string,
  written: string[],
  deleted: string[],
  added: string[] = [],
  limit = MAX_CHECKED_ENTRIES,
): string | undefined {
  const caseless = process.platform === 'win32' || process.platform === 'darwin';
  const budget = { left: limit };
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
  const listed = new Map<string, string[]>();
  const namesIn = (folder: string): string[] => {
    let found = listed.get(folder);
    if (!found) {
      try {
        found = readdirSync(folder);
      } catch {
        // A folder still to be made.
        found = [];
      }
      listed.set(folder, found);
    }
    return found;
  };
  for (const path of written) {
    const parts = path.split('/');
    if (caseless) {
      const other = names.get(path.toLowerCase());
      if (other !== undefined && other !== path) return `${path} and ${other} differ only in case`;
      names.set(path.toLowerCase(), path);
      // The folders on the way of every path of the point spelled one way only: two spellings would be one folder.
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join('/');
        const spelled = names.get(`${prefix.toLowerCase()}/`);
        if (spelled !== undefined && spelled !== prefix) return `${prefix} and ${spelled} differ only in case`;
        names.set(`${prefix.toLowerCase()}/`, prefix);
      }
      // Every name on the way, folders included, as the disk spells it.
      for (let i = 0; i < parts.length; i++) {
        const name = parts[i]!;
        const clash = namesIn(join(root, ...parts.slice(0, i))).find((entry) => entry !== name && entry.toLowerCase() === name.toLowerCase());
        if (clash) return `${path} differs only in case from ${[...parts.slice(0, i), clash].join('/')}, which is there`;
      }
    }
    const full = join(root, ...parts);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      const under = filesUnder(full, path, budget);
      if (!under) return `there are more than ${limit} entries to check under the folders the restore replaces; it is refused rather than half checked`;
      const left = under.find((file) => !gone.has(file));
      if (left !== undefined) return `${path} is a folder with files the checkpoint does not cover (${left}, an ignored one perhaps)`;
    }
  }
  // A file the starting capture does not hold (an ignored one, say) where the point puts one: written over, its
  // content would be lost with no copy of it. The owner decides what to do with it.
  const uncovered = added.filter((path) => {
    try {
      return !lstatSync(join(root, ...path.split('/'))).isDirectory();
    } catch {
      return false;
    }
  });
  // Last: a name of another case is told as such above.
  if (uncovered.length) {
    const shownPaths = uncovered.slice(0, 10).join(', ') + (uncovered.length > 10 ? ` and ${uncovered.length - 10} more` : '');
    return `files the backup does not hold are where the point puts files (${shownPaths}); move or remove them, or commit them, first`;
  }
  return undefined;
}
