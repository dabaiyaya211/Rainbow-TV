// RAI-49: the sign-in page is opened automatically only by the card that started the sign-in, and only once.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutoOpenGate } from '../web/src/components/jimeng/authAutoOpen.ts';

const URL_A = 'https://jimeng.jianying.com/ai-tool/cli-auth?code=a';
const waitingNoLink = { phase: 'waiting' };
const waiting = { phase: 'waiting', authUrl: URL_A };

test('the instance that called login() opens the page once, however many status updates follow', () => {
  const opened: string[] = [];
  const card = createAutoOpenGate();
  card.arm();
  card.offer(waitingNoLink, (u: string) => { opened.push(u); });
  assert.equal(opened.length, 0);
  card.offer(waiting, (u: string) => { opened.push(u); });
  card.offer(waiting, (u: string) => { opened.push(u); });
  card.offer({ ...waiting }, (u: string) => { opened.push(u); });
  assert.deepEqual(opened, [URL_A]);
});

test('an instance that never called login() (the points label on the canvas) does not open the page', () => {
  const opened: string[] = [];
  const card = createAutoOpenGate();
  const chip = createAutoOpenGate();
  card.arm();
  chip.offer(waiting, (u: string) => { opened.push(u); });
  card.offer(waiting, (u: string) => { opened.push(u); });
  chip.offer(waiting, (u: string) => { opened.push(u); });
  assert.deepEqual(opened, [URL_A], 'one open for one sign-in, from the card only');
});

test('a remounted card (new instance) does not open the same sign-in again', () => {
  const opened: string[] = [];
  const first = createAutoOpenGate();
  first.arm();
  first.offer(waiting, (u: string) => { opened.push(u); });
  const remounted = createAutoOpenGate();
  remounted.offer(waiting, (u: string) => { opened.push(u); });
  assert.deepEqual(opened, [URL_A]);
});

test('an older failed status seen right after login() is called does not cancel the new sign-in', () => {
  const opened: string[] = [];
  const card = createAutoOpenGate();
  card.arm();
  card.offer({ phase: 'failed' }, (u: string) => { opened.push(u); });
  card.offer(waiting, (u: string) => { opened.push(u); });
  assert.deepEqual(opened, [URL_A]);
});

test('a sign-in that ends before it has a link leaves nothing armed for the next one', () => {
  const opened: string[] = [];
  const card = createAutoOpenGate();
  card.arm();
  card.offer(waitingNoLink, (u: string) => { opened.push(u); });
  card.offer({ phase: 'failed' }, (u: string) => { opened.push(u); });
  card.offer(waiting, (u: string) => { opened.push(u); }); // someone else's later sign-in
  assert.equal(opened.length, 0);
});

test('disarm: when login() comes back without a running sign-in nothing is opened', () => {
  const opened: string[] = [];
  const card = createAutoOpenGate();
  card.arm();
  card.disarm();
  card.offer(waiting, (u: string) => { opened.push(u); });
  assert.equal(opened.length, 0);
});

test('a second sign-in (login() called again) opens its page once more', () => {
  const opened: string[] = [];
  const card = createAutoOpenGate();
  card.arm();
  card.offer(waiting, (u: string) => { opened.push(u); });
  card.offer({ phase: 'idle' }, (u: string) => { opened.push(u); });
  card.arm();
  card.offer({ phase: 'waiting', authUrl: URL_A + '2' }, (u: string) => { opened.push(u); });
  assert.deepEqual(opened, [URL_A, URL_A + '2']);
});
