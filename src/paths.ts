import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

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
