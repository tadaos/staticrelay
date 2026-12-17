// The engine as a library with schedules on the real clock: one that comes due
// in a second (and runs), others far ahead. Then `stop()`; prints "stopped" once
// it resolves. Nothing of the schedules may keep Node up after that.
import { Engine } from '../../src/engine.ts';
import type { AgentAdapter } from '../../src/types.ts';

const workDir = process.argv[2];
const adapter: AgentAdapter = {
  kind: 'fake',
  open: () => ({
    alive: true,
    async runTurn() {
      return { text: 'ok', isError: false };
    },
    interrupt() {},
    close() {},
  }),
};

const engine = new Engine({ workDir });
engine.addAgent({ name: 'a', adapter });
await engine.start();
const ran = new Promise<void>((res) => engine.on((event) => event.type === 'turn' && event.record.status === 'completed' && res()));
engine.addSchedule({ agent: 'a', text: 'soon', when: { type: 'once', at: Date.now() + 200 } });
engine.addSchedule({ agent: 'a', text: 'every', when: { type: 'interval', everyMs: 60_000 } });
engine.addSchedule({ agent: 'a', text: 'daily', when: { type: 'daily', time: '03:00' } });
await ran;
await engine.stop();
console.log('stopped');
