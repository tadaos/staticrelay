// Plays a newer engine: opens the state file at the next schema version, writes
// a record, says "ready" and waits to be killed, leaving its WAL behind.
import { Store } from '../../src/store.ts';

const [dbPath] = process.argv.slice(2);
const store = new Store(dbPath, { migrations: [() => {}] });
store.put([{ type: 'turn', record: { id: 1, agent: 'a', messageId: 1, status: 'running', startedAt: 1 } }]);
console.log('ready');
setInterval(() => {}, 60_000);
