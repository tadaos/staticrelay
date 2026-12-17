// The times of a daily schedule across changes of clock: America/New_York in 2030 by default; with "nuuk",
// America/Nuuk, whose change to summer time in 2030 skips from Saturday 23:00 to Sunday 00:00.
const nuuk = process.argv[2] === 'nuuk';
process.env.TZ = nuuk ? 'America/Nuuk' : 'America/New_York';
const { lastDaily, nextDaily } = await import('../../src/engine.ts');
const at = (text: string) => new Date(text).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
console.log(
  JSON.stringify(
    nuuk
      ? {
          saturday: iso(nextDaily({ type: 'daily', time: '23:30', weekdays: [6] }, at('2030-03-30T22:00:00Z'))),
          saturdayLast: iso(lastDaily({ type: 'daily', time: '23:30', weekdays: [6] }, at('2030-03-31T01:20:00Z'))),
        }
      : {
          skipped: iso(nextDaily({ type: 'daily', time: '02:30' }, at('2030-03-09T17:00:00Z'))),
          skippedLast: iso(lastDaily({ type: 'daily', time: '02:30' }, at('2030-03-10T09:00:00Z'))),
          repeated: iso(nextDaily({ type: 'daily', time: '01:30' }, at('2030-11-02T17:00:00Z'))),
          afterRepeated: iso(nextDaily({ type: 'daily', time: '01:30' }, at('2030-11-03T05:30:00Z'))),
          repeatedLast: iso(lastDaily({ type: 'daily', time: '01:30' }, at('2030-11-03T06:45:00Z'))),
        },
  ),
);
