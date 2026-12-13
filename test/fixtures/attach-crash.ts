// Runs an engine on a state file with an agent whose turn never ends: one attachment goes with
// the message that runs, another with a message queued behind it, a third is added and never
// used. Says "ready <ids as JSON>" and waits to be killed.
import { Engine } from '../../src/engine.ts';
import type { AgentAdapter } from '../../src/types.ts';

const [dbPath, workDir] = process.argv.slice(2);
const hanging: AgentAdapter = {
  kind: 'fake',
  open: () => ({
    alive: true,
    runTurn: () => new Promise(() => {}),
    interrupt() {},
    close() {},
  }),
};
const engine = new Engine({ dbPath, workDir });
engine.addAgent({ name: 'a', adapter: hanging });
const png = new Uint8Array(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
const running = engine.addAttachment({ name: 'running.png', mimeType: 'image/png', data: png });
const queued = engine.addAttachment({ name: 'queued.txt', mimeType: 'text/plain', data: new TextEncoder().encode('later') });
const unused = engine.addAttachment({ name: 'unused.txt', mimeType: 'text/plain', data: new TextEncoder().encode('never') });
engine.submit('a', 'hang', 'ask', 'queue', [running.id]);
engine.submit('a', 'later', 'ask', 'queue', [queued.id]);
// Once the turn is stored as running.
setTimeout(() => console.log(`ready ${JSON.stringify({ running: running.id, queued: queued.id, unused: unused.id })}`), 50);
setInterval(() => {}, 1000);
