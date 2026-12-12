// The engine as a library, with nothing else keeping Node up: the agent's first
// process goes 300 ms after it is closed, by a timer that does not hold Node.
// Prints the answer of the turn that waits for it, then "stopped".
import { Engine } from '../../src/engine.ts';
import { USER, type AgentAdapter } from '../../src/types.ts';

const adapter: AgentAdapter = {
  kind: 'late-exit',
  open: () => {
    let exit!: () => void;
    const exited = new Promise<void>((done) => (exit = done));
    let closed = false;
    return {
      alive: true,
      exited,
      async runTurn() {
        return { text: 'ok', isError: false };
      },
      interrupt() {},
      close() {
        if (closed) return;
        closed = true;
        setTimeout(exit, 300).unref();
      },
    };
  },
};

const engine = new Engine({ interruptGraceMs: 2_000 });
engine.addAgent({ name: 'a', adapter });
await engine.ask(USER, 'a', 'one');
engine.updateAgent('a', { role: 'again' });
console.log(await engine.ask(USER, 'a', 'two'));
await engine.stop();
console.log('stopped');
