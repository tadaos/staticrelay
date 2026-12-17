// Runs an engine on a state file with an agent on the fake ACP CLI, until its first
// turn hangs with the conversation's id stored, then says "ready" and waits to be killed.
import { fileURLToPath } from 'node:url';
import { AcpAdapter } from '../../src/adapters/acp.ts';
import { Engine } from '../../src/engine.ts';
import { USER } from '../../src/types.ts';

const [dbPath, workDir] = process.argv.slice(2);
const fake = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url));
const engine = new Engine({ dbPath, workDir });
await engine.start();
engine.addAgent({ name: 'a', adapter: new AcpAdapter('fake-acp', { command: process.execPath, args: [fake] }) });
engine.on((event) => {
  if (event.type === 'turn' && event.record.status === 'running' && event.record.sessionId) console.log('ready');
});
await engine.ask(USER, 'a', 'hang');
