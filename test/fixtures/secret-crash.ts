// Runs an engine until a turn holds a secret file, says "holding <path>", and
// waits to be killed: a crash that leaves the file behind.
import { Engine } from '../../src/engine.ts';
import { USER } from '../../src/types.ts';
import { bridged } from '../bridged.ts';

const [workDir] = process.argv.slice(2);
const engine = new Engine({ workDir, approvals: true, secretRequests: true });
await engine.start();
const { adapter } = bridged(async ({ tool }) => {
  const answer = await tool('request_secret', { label: 'k', reason: 'r' });
  console.log(`holding ${/in the file (\S+)\. Use it/.exec(answer.text)?.[1]}`);
  await new Promise(() => {});
  return { text: 'never', isError: false };
});
engine.addAgent({ name: 'a', adapter });
engine.on((event) => {
  if (event.type === 'request' && event.record.kind === 'secret' && event.record.status === 'pending') {
    engine.provideSecret(event.record.id, 'v');
  }
});
await engine.ask(USER, 'a', 'go');
