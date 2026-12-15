// The times of a daily schedule across the changes of clock of America/New_York in 2030.
process.env.TZ = 'America/New_York';
const { lastDaily, nextDaily } = await import('../../src/engine.ts');
const at = (text: string) => new Date(text).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
console.log(
  JSON.stringify({
    skipped: iso(nextDaily({ type: 'daily', time: '02:30' }, at('2030-03-09T17:00:00Z'))),
    skippedLast: iso(lastDaily({ type: 'daily', time: '02:30' }, at('2030-03-10T09:00:00Z'))),
    repeated: iso(nextDaily({ type: 'daily', time: '01:30' }, at('2030-11-02T17:00:00Z'))),
    afterRepeated: iso(nextDaily({ type: 'daily', time: '01:30' }, at('2030-11-03T05:30:00Z'))),
    repeatedLast: iso(lastDaily({ type: 'daily', time: '01:30' }, at('2030-11-03T06:45:00Z'))),
  }),
);
