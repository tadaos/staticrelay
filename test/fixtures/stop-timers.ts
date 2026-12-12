// The engine as a library, with an adapter whose processes never say they are
// gone. Scenario "queue": the agent is removed and restored, and a message waits
// in its queue for the old process. Scenario "reopen": its peers change, and the
// next turn waits for the old process before it reopens. Then `stop()`; prints
// one line, `{ stopMs, answer }`, once it resolves.
import { Engine } from '../../src/engine.ts';
import { USER, type AgentAdapter } from '../../src/types.ts';

const scenario = process.argv[2];
const adapter: AgentAdapter = {
  kind: 'never-exits',
  open: () => ({
    alive: true,
    exited: new Promise<void>(() => {}),
    async runTurn() {
      return { text: 'ok', isError: false };
    },
    interrupt() {},
    close() {},
  }),
};

// The default grace (10 s); a short cap, as the test's own measure.
const engine = new Engine({ exitCapMs: 1_000 });
engine.addAgent({ name: 'a', adapter });
await engine.ask(USER, 'a', 'one');
if (scenario === 'queue') {
  engine.removeAgent('a');
  engine.restoreAgent('a', adapter);
} else {
  engine.setPeers('a', []);
}
const answer = engine.ask(USER, 'a', 'two').catch((error: Error) => `rejected: ${error.message}`);
await new Promise((res) => setTimeout(res, 100));
const started = Date.now();
await engine.stop();
console.log(JSON.stringify({ stopMs: Date.now() - started, answer: await answer }));
