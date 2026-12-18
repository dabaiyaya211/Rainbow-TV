import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ProjectStore } from '../../server/projects/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { makeValidPng } from './media.ts';

const [root, projectId, canvasId, nodeId, color, source] = process.argv.slice(2);
const store = new ProjectStore(root);
const filename = 'frame.png';
const buffer = makeValidPng(Number(color));

// Simulate slow index I/O after taking a snapshot. Without a cross-process lock,
// writers can now reliably race on the same snapshot even on fast local disks.
const read = store.readAssetIndex.bind(store);
store.readAssetIndex = async (dir) => {
  const snapshot = await read(dir);
  await delay(50);
  return snapshot;
};

async function waitForOtherWriters() {
  const start = once(process, 'message');
  process.send!('ready');
  await start;
}

if (source === 'uploaded') {
  const file = path.join(root, filename);
  await writeFile(file, buffer);
  await waitForOtherWriters();
  const asset = await store.importAssetFile(projectId, file, { filename, canvasId, nodeId, source });
  await store.updateNode(projectId, canvasId, nodeId, { data: { outputAssets: [asset] } });
  process.send!(asset);
} else {
  const unexpected = async () => { throw new Error('Expected only an image request'); };
  const executor = new WorkflowExecutor(store, {
    generateText: unexpected,
    generateAudio: unexpected,
    generateVideo: unexpected,
    generateImage: async ({ model }) => {
      await waitForOtherWriters();
      return { model: model!, outputs: [{ buffer, filename, mimeType: 'image/png' }] };
    },
  });
  const { node } = await executor.runNode(projectId, canvasId, nodeId);
  process.send!(node.data.outputAssets![0]);
}
