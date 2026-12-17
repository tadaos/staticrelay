// Preloaded (`--import`) into a `strelay` started by a test: `claude` runs the
// fake CLI instead of the real one. Nothing else changes.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const fakes = { claude: fileURLToPath(new URL('./fake-claude.mjs', import.meta.url)) };
const spawn = cp.spawn;
cp.spawn = (command, args, options) =>
  Object.hasOwn(fakes, command) ? spawn(process.execPath, [fakes[command], ...args], options) : spawn(command, args, options);
syncBuiltinESMExports();
