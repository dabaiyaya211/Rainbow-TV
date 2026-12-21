import { accessSync, appendFileSync, constants, globSync } from 'node:fs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { HEAVY_3D_FILES, isAgentTest, isBrowserTest } from '../browser-test-files.mjs';
import { liveCases, liveFiles } from '../test-live-exclusions.mjs';

const [, , group, summaryPath] = process.argv;
const reference = 'tests/reference-scenarios.test.ts';
const focused = {
  media: { file: reference, pattern: /^SC-02, SC-06 & SC-07:/ },
  rainbow: { file: 'tests/runtime-config.test.ts', pattern: /^desktop hides direct pricing before page load, renders notices as text, and refreshes on wake$/ },
};

function matchesGroup(file) {
  if (file === reference || liveFiles.has(file) || !isBrowserTest(file)) return false;
  if (HEAVY_3D_FILES.has(file)) return group === '3d';
  return group === (isAgentTest(file) ? 'agent' : 'regular');
}

const focus = focused[group];
const files = focus ? [focus.file] : globSync('tests/**/*.test.ts').filter(matchesGroup).sort();
if (!files.length) throw new Error(`Empty Chrome group: ${group}`);
accessSync('web/dist/index.html', constants.R_OK);
console.log(`${group}: ${files.length} files\n${files.join('\n')}`);
const stream = run({
  files, concurrency: 1, timeout: 240_000, forceExit: true,
  execArgv: ['--experimental-strip-types', '--import', './tests/rainbow-test-mode.mjs'],
  testNamePatterns: focus?.pattern,
  testSkipPatterns: liveCases.map(pattern => new RegExp(pattern)),
});

let executed = 0;
let summary;
stream.on('test:pass', data => {
  if (data.skip || data.todo || data.details.type === 'suite' || files.includes(data.name)) return;
  if (!focus || focus.pattern.test(data.name)) executed++;
});
stream.on('test:summary', data => {
  if (!data.file) summary = data;
});
for await (const chunk of stream.compose(new spec())) process.stdout.write(chunk);
if (!summary) throw new Error(`Missing ${group} test summary`);
const { passed, failed, cancelled, skipped, todo } = summary.counts;
const line = `${group}: ${passed} passed, ${failed} failed, ${cancelled} cancelled, ${skipped} skipped, ${todo} todo (${Math.round(summary.duration_ms / 1000)}s)`;
if (summaryPath) appendFileSync(summaryPath, `- ${line}\n`);
if (!summary.success || skipped || todo || !executed || (focus && executed !== 1)) {
  throw new Error(`${line}; matched passes: ${executed}`);
}
