import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectUsageProjects } from '../web/src/utils/usageProjectList.ts';

const projects = [0, 3, 8, 2, 4, 8, 1, 7].map((costUsd, index) => ({
  projectId: String(index),
  projectName: `Studio ${index}`,
  costUsd,
  generations: costUsd ? 1 : 0,
}));

test('OPEND-7369: show the five highest costs, keeping ties stable and the source intact', () => {
  const original = structuredClone(projects);
  const collapsed = selectUsageProjects(projects);
  assert.deepEqual(collapsed.rows.map(row => row.projectId), ['2', '5', '7', '4', '1']);
  assert.equal(collapsed.canExpand, true);
  const expanded = selectUsageProjects(projects, { expanded: true });
  assert.deepEqual(expanded.rows.map(row => row.costUsd), [8, 8, 7, 4, 3, 2, 1, 0]);
  assert.equal(expanded.canExpand, true);
  assert.deepEqual(selectUsageProjects(projects), collapsed);
  assert.deepEqual(projects, original);
});

test('OPEND-7369: search the full list before limiting, without rescaling cost bars', () => {
  const result = selectUsageProjects(projects, { query: '  sTUDIO 6 ' });
  assert.deepEqual(result.rows, [projects[6]]);
  assert.equal(result.maxCost, 8);
  assert.equal(result.canExpand, false);
  assert.equal(selectUsageProjects(projects.slice(0, 5)).canExpand, false);
  assert.equal(selectUsageProjects(projects, { query: '   ', hideZero: true }).count, 7);
});

test('OPEND-7369: distinguish hidden zero costs from no matches and no projects', () => {
  const zero = [{ ...projects[0], projectName: '春日' }];
  const options = { hideZero: true };
  assert.equal(selectUsageProjects(zero, options).onlyZeroCost, true);
  assert.equal(selectUsageProjects([], options).onlyZeroCost, false);
  assert.equal(selectUsageProjects(zero, { ...options, query: '秋' }).onlyZeroCost, false);
  assert.equal(selectUsageProjects(projects, { ...options, query: 'Studio 0' }).onlyZeroCost, true);
  assert.deepEqual(selectUsageProjects(zero, { query: '春' }).rows, zero);
});

test('OPEND-7369: hide known zeros, retaining unknown expenses and small nonzero estimates', () => {
  const settled = { ...projects[0], generations: 1, settledCostUsd: 0 };
  const unknown = { ...projects[1], costUsd: 0, unknownCostCount: 1 };
  const tiny = { ...projects[2], costUsd: 0.000001 };
  const result = selectUsageProjects([settled, unknown, tiny], { hideZero: true });
  assert.deepEqual(result.rows, [tiny, unknown]);
  assert.equal(result.onlyZeroCost, false);
});
