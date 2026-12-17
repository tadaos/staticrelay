// The first attempt of the bridge to listen fails, as a port refused for a moment; the second works. Prints
// how each `start()` went, then stops.
import { Server } from 'node:http';
import { Engine } from '../../src/engine.ts';

const listen = Server.prototype.listen;
let failNext = true;
Server.prototype.listen = function (this: Server, ...args: unknown[]) {
  if (failNext) {
    failNext = false;
    process.nextTick(() => this.emit('error', new Error('listen EACCES: refused for a moment')));
    return this;
  }
  return (listen as (...a: unknown[]) => Server).apply(this, args);
} as typeof listen;

const engine = new Engine({ workDir: process.argv[2] });
console.log(await engine.start().then(() => 'first: open', () => 'first: refused'));
console.log(await engine.start().then(() => 'second: open', (error: Error) => `second: ${error.message}`));
await engine.stop();
