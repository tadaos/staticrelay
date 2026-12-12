import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

test('the published types leave out the test hooks of the engine and the store', () => {
  const out = mkdtempSync(join(tmpdir(), 'strelay-types-'));
  try {
    const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json'), '--emitDeclarationOnly', '--outDir', out]);
    const engine = readFileSync(join(out, 'engine.d.ts'), 'utf8');
    const store = readFileSync(join(out, 'store.d.ts'), 'utf8');
    expect(engine).toContain('dbPath?:');
    expect(engine).not.toMatch(/\bmigrations\?:/);
    expect(store).toContain('MIGRATIONS');
    expect(store).not.toMatch(/\b(migrations|beforeLock|afterCommit)\?:/);
    // `Store` is public (the package's main entry exports it): only the path is.
    expect(store.match(/constructor\(.*\);/g)).toEqual(['constructor(path?: string);']);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 30_000);
