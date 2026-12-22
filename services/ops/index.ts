import { createCollector, dailyReport, reportingDay } from './server.ts';

const [, , action, filename, day = reportingDay(Date.now())] = process.argv;
if (!filename || !['serve', 'daily'].includes(action)) {
  throw new Error('Usage: node services/ops/index.ts serve|daily DATABASE [YYYY-MM-DD]');
}
if (action === 'daily') {
  console.table(dailyReport(filename, day));
} else {
  process.umask(0o077);
  createCollector(filename).listen(8787, '127.0.0.1', () => {
    console.log('RainbowTV ops: http://127.0.0.1:8787/v1/events');
  });
}
