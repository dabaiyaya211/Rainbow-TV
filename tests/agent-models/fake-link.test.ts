import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFakeLink } from './fake-link.ts';

test('fake Link serves all four routes and records only paths, auth presence and models', async (t) => {
  const model = 'provider/test-model';
  const link = await startFakeLink([model]);
  t.after(link.close);

  const list = await fetch(link.baseUrl + '/v1/models?ignore=me');
  assert.deepEqual((await list.json()).data.map((item: { id: string }) => item.id), [model]);

  async function post(path: string, headers: Record<string, string>) {
    const response = await fetch(link.baseUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model, input: 'not recorded' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.model, model);
    return body;
  }
  const chat = await post('/v1/chat/completions', { authorization: 'Bearer dummy' });
  assert.equal(chat.choices[0].message.content, 'ok');
  const responses = await post('/v1/responses', {});
  assert.equal(responses.output[0].content[0].text, 'ok');
  const messages = await post('/v1/messages', { 'x-api-key': 'dummy' });
  assert.equal(messages.content[0].text, 'ok');

  assert.deepEqual(link.requests, [
    { path: '/v1/models', hasAuth: false },
    { path: '/v1/chat/completions', hasAuth: true, model },
    { path: '/v1/responses', hasAuth: false, model },
    { path: '/v1/messages', hasAuth: true, model },
  ]);
});

test('unknown POST routes reject invalid JSON before parsing the body', async t => {
  const link = await startFakeLink();
  t.after(link.close);
  const post = (path: string) => fetch(link.baseUrl + path, { method: 'POST', body: '{' });
  assert.equal((await post('/unknown')).status, 404);
  assert.equal((await post('/v1/responses')).status, 400);
});
