// M10 (RAI-30): the canvas treats the customer's Jimeng models as ready (when signed in) and says
// which balance a run spends.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateNodeModelAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import { listJimengModels } from '../server/providers/jimeng-cli.ts';
import { spendSourceNotice } from '../shared/jimeng.ts';
import type { AccountStatus, CanvasNode, ProviderConfig } from '../shared/types.ts';

const RAINBOW: ProviderConfig = { id: 'opendesign-account', kind: 'opendesign-account', name: 'Rainbow', enabled: true };
const JIMENG: ProviderConfig = { id: 'jimeng-cli', kind: 'jimeng-cli', name: '即梦', enabled: true };
const SIGNED_IN: AccountStatus = {
  signedIn: true, mode: 'opendesign', connectorInstalled: true, checkedAt: '2026-12-22T00:00:00.000Z',
  userId: 'u-1', workspaceId: 'w', workspaceName: 'Personal', plan: 'Go',
  workspaces: [{ workspaceId: 'w', workspaceName: 'Personal', workspaceType: 'personal' }],
};

function node(type: 'image' | 'video'): CanvasNode {
  const image = type === 'image';
  return {
    id: 'n', type, position: { x: 0, y: 0 },
    data: {
      label: 'n', nodeType: type, status: 'idle', mode: image ? 'text-to-image' : 'text-to-video',
      model: image ? 'jimeng/4.0' : 'jimeng/seedance2.0fast', providerId: 'jimeng-cli', prompt: 'a cat',
    },
  };
}

for (const type of ['image', 'video'] as const) {
  test(`canvas: a Jimeng ${type} node is ready to run when the catalog offers the model`, () => {
    const n = node(type);
    const res = evaluateNodeModelAvailability({
      node: n, nodeModality: type, modelId: n.data.model, currentModel: listJimengModels().find(m => m.id === n.data.model),
      models: listJimengModels(), providers: [RAINBOW, JIMENG], accountStatus: SIGNED_IN, standalone: true,
      modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: true,
    });
    assert.equal(res.ready, true, 'reason' in res ? String((res as { reason?: string }).reason) : '');
  });
}

test('canvas: the two spend sources are worded apart', () => {
  assert.notEqual(spendSourceNotice('jimeng'), spendSourceNotice('rainbow'));
  assert.match(spendSourceNotice('jimeng'), /即梦积分/);
  assert.match(spendSourceNotice('rainbow'), /Rainbow 额度/);
});
