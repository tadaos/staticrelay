// Runs an engine on a state file until a turn is waiting for an approval, with
// another message queued behind it, then says "ready" and waits to be killed.
import { fileURLToPath } from 'node:url';
import { ClaudeAdapter } from '../../src/adapters/claude.ts';
import { Engine } from '../../src/engine.ts';
import { USER } from '../../src/types.ts';

const [dbPath, workDir] = process.argv.slice(2);
const fake = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const engine = new Engine({ dbPath, workDir, approvals: true });
await engine.start();
engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fake]) });
engine.on((event) => {
  if (event.type === 'request' && event.record.status === 'pending') {
    engine.send(USER, 'a', 'pid');
    console.log('ready');
  }
});
await engine.ask(USER, 'a', 'pid');
await engine.ask(USER, 'a', 'go');
