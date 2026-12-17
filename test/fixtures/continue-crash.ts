// An engine on a state file, with `autoContinue`, whose agent never ends a turn.
// "first" sends it a message; later runs only start, and so go on with what the
// previous one left cut. Prints "ready" once a turn runs (and waits to be killed),
// or "nothing" when no turn started (and stops). The clock stands still: the
// window of the limit of continuations is the test's, not the real one's.
import { Engine } from '../../src/engine.ts';
import { USER, type AgentAdapter } from '../../src/types.ts';

const [dbPath, workDir, mode] = process.argv.slice(2);
const adapter: AgentAdapter = {
  kind: 'fake',
  open: () => ({
    alive: true,
    runTurn: (_prompt, onEvent) => {
      onEvent({ type: 'session', sessionId: 's-a' });
      console.log('ready');
      return new Promise(() => {});
    },
    interrupt() {},
    close() {},
  }),
};

const engine = new Engine({
  dbPath,
  workDir,
  autoContinue: true,
  clock: { now: () => Date.UTC(2030, 0, 1), setTimeout: () => 0, clearTimeout: () => {} },
});
engine.addAgent({ name: 'a', adapter });
await engine.start();
if (mode === 'first') void engine.ask(USER, 'a', 'work').catch(() => {});
await engine.idle().then(() => undefined, () => undefined);
// Nothing ran: say so and end.
await new Promise((res) => setTimeout(res, 200));
console.log('nothing');
await engine.stop();
