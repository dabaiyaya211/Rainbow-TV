import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyAgentTool,
  describeAgentApproval,
  formatAgentToolSummary,
  formatConsumerAgentError,
  isInternalAgentToolName,
  localizeAgentToolLabel,
} from '../shared/agent-utils.ts';
import { mediaLimitMessage } from '../shared/media-limit.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Agent UX polish: plain-language approvals & tool summaries', () => {
  it('hides internal tool names and English schema descriptions from main approval copy and moves them to technicalDetail', () => {
    const rawSchema =
      'Node charSheet · Execute a single canvas node (text/director/image/video/audio/editor) and save generated assets locally.';
    const display = describeAgentApproval(
      {
        kind: 'tool',
        tool: 'opentv_run_node',
        target: 'opentv_run_node',
        title: 'opentv_run_node',
        summary: rawSchema,
        detail: rawSchema,
      },
      true,
    );

    assert.equal(display.heading, '生成节点素材');
    assert.equal(display.target, 'charSheet');
    assert.ok(!display.summary.includes('opentv_run_node'));
    assert.ok(!display.summary.includes('Execute a single canvas node'));
    assert.match(display.summary, /charSheet/);
    assert.ok(display.technicalDetail?.includes('opentv_run_node'));
    assert.ok(display.technicalDetail?.includes('Execute a single canvas node'));
  });

  it('recognizes internal OpenDesign TV tool identifiers and never leaks them as approval target', () => {
    assert.equal(isInternalAgentToolName('opentv_run_node'), true);
    assert.equal(isInternalAgentToolName('mcp_opentv_run_workflow'), true);
    assert.equal(isInternalAgentToolName('charSheet'), false);

    const fallback = describeAgentApproval(
      {
        kind: 'tool',
        target: 'opentv_custom_action',
        title: 'opentv_custom_action',
        summary: 'Execute a custom operation on canvas.',
        detail: 'Execute a custom operation on canvas.',
      },
      true,
    );
    assert.equal(fallback.heading, '确认执行操作');
    assert.equal(fallback.target, undefined);
    assert.ok(!fallback.summary.includes('Execute a custom'));
    assert.ok(fallback.technicalDetail?.includes('opentv_custom_action'));
  });

  it('formats common tool JSON summaries into concise human text and strips raw/truncated JSON', () => {
    assert.equal(
      formatAgentToolSummary(
        { tool: 'opentv_create_story_entity', summary: '{"id":"ent-10ce67","name":"凌霜"}' },
        true,
      ),
      '凌霜',
    );
    assert.equal(
      formatAgentToolSummary(
        { tool: 'opentv_create_story_entity', summary: '{"id":"ent-10ce67","name":"凌...' },
        true,
      ),
      undefined,
    );
    assert.equal(
      formatAgentToolSummary(
        {
          tool: 'opentv_batch_build_workflow',
          summary: '{"canvas":{"schemaVersion":1,"nodes":[1,2,3],"edges":[1,2]}}',
        },
        true,
      ),
      '3 个节点 · 2 条连线',
    );
    assert.equal(
      formatAgentToolSummary(
        { tool: 'opentv_batch_build_workflow', summary: '{"canvas":{"schemaVersi...' },
        true,
      ),
      undefined,
    );
    assert.equal(
      formatAgentToolSummary(
        { tool: 'opentv_update_plan', summary: '{"ok":true,"count":7}' },
        true,
      ),
      '7 项计划',
    );
    assert.equal(
      formatAgentToolSummary(
        { tool: 'opentv_write_canvas_file', summary: '{"relativePath":"assets/script.md"}' },
        true,
      ),
      'assets/script.md',
    );
    assert.equal(
      formatAgentToolSummary(
        { tool: 'opentv_write_canvas_file', summary: '{"relativePath":"assets/s...' },
        true,
      ),
      undefined,
    );
    assert.equal(
      formatAgentToolSummary({ tool: 'opentv_update_node', summary: '{"ok":true}' }, true),
      undefined,
    );
    assert.equal(
      formatAgentToolSummary({ tool: 'opentv_run_node', summary: 'charSheet' }, true),
      'charSheet',
    );
  });

  it('keeps the target file visible for plain-path file approvals', () => {
    const display = describeAgentApproval(
      {
        kind: 'file',
        tool: 'opentv_write_canvas_file',
        target: 'opentv_write_canvas_file',
        title: 'opentv_write_canvas_file',
        detail: 'assets/scripts/one.md',
      },
      true,
    );
    assert.equal(display.heading, '写入项目文件');
    assert.equal(display.target, 'one.md');
    assert.match(display.summary, /one\.md/);
    assert.ok(display.technicalDetail?.includes('assets/scripts/one.md'));
  });

  it('localizes remaining confirm tools and filters English schema descriptions', () => {
    const exp = describeAgentApproval(
      {
        kind: 'tool',
        tool: 'opentv_export_project',
        target: 'opentv_export_project',
        title: 'opentv_export_project',
        summary: 'Save the project archive to disk.',
        detail: '{"outputPath":"exports/demo.zip"}',
      },
      true,
    );
    assert.equal(exp.heading, '导出项目文件');
    assert.equal(exp.target, 'demo.zip');
    assert.ok(!exp.summary.includes('Save the project'));

    const cancel = describeAgentApproval(
      {
        kind: 'tool',
        tool: 'cancel_job',
        target: 'cancel_job',
        title: 'cancel_job',
        summary: 'Abort a running generation job.',
        detail: '{"jobId":"job-42"}',
      },
      true,
    );
    assert.equal(cancel.heading, '取消运行任务');
    assert.equal(cancel.target, 'job-42');
    assert.match(cancel.summary, /job-42/);

    const build3d = describeAgentApproval(
      {
        kind: 'tool',
        tool: 'opentv_build_3d_sculta',
        target: 'opentv_build_3d_sculta',
        title: 'opentv_build_3d_sculta',
        summary: 'Compile 3D scene geometry from script.',
        detail: '{"name":"rooftop"}',
      },
      true,
    );
    assert.equal(build3d.heading, '构建 3D 场景模型');
    assert.equal(build3d.target, 'rooftop');

    const render3d = describeAgentApproval(
      {
        kind: 'tool',
        tool: 'render_3d_views',
        target: 'render_3d_views',
        title: 'render_3d_views',
        summary: 'Render multi-angle views from the 3D stage.',
        detail: '{"stageId":"stage-1"}',
      },
      true,
    );
    assert.equal(render3d.heading, '渲染 3D 视角图');
    assert.equal(render3d.target, 'stage-1');

    const generic = describeAgentApproval(
      {
        kind: 'tool',
        tool: 'opentv_unknown_confirm',
        target: 'opentv_unknown_confirm',
        title: 'opentv_unknown_confirm',
        summary: 'Abort current pipeline step immediately.',
        detail: 'Abort current pipeline step immediately.',
      },
      true,
    );
    assert.equal(generic.heading, '确认执行操作');
    assert.ok(!generic.summary.includes('Abort current'));
  });

  it('classifies and localizes opentv_write_canvas_file cleanly', () => {
    const classified = classifyAgentTool('opentv_write_canvas_file', { relativePath: 'assets/ep1.md' });
    assert.equal(classified.label, 'Wrote ep1.md');
    assert.equal(localizeAgentToolLabel(classified.label, true), '写入 ep1.md');
    assert.equal(localizeAgentToolLabel('opentv write canvas file', true), '写入画布脚本');
  });
});

describe('UI copy, ordering, and cold-start regressions', () => {
  it('renders running job count badge before the "个任务运行中" label in CanvasSubBar', async () => {
    const src = await readFile(path.join(REPO_ROOT, 'web/src/components/chrome/CanvasSubBar.tsx'), 'utf8');
    const badgeIdx = src.indexOf('<Badge count={totalRunningCount}');
    const labelIdx = src.indexOf('t.workspace.runningJobs');
    assert.ok(badgeIdx > 0 && labelIdx > 0, 'Expected running jobs badge and label in CanvasSubBar.tsx');
    assert.ok(badgeIdx < labelIdx, 'Count badge must render before runningJobs label');
  });

  it('uses creator-friendly export toast copy without FFmpeg jargon', async () => {
    const src = await readFile(path.join(REPO_ROOT, 'web/src/store/useAppStore.ts'), 'utf8');
    assert.ok(!src.includes('FFmpeg 成片合成完成'));
    assert.ok(src.includes("'视频已合成'"));
    assert.ok(src.includes("'Video export complete'"));
  });

  it('shows connectModels instead of localKeys in HomeShell when signed out without BYOK keys', async () => {
    const src = await readFile(path.join(REPO_ROOT, 'web/src/components/home/HomeShell.tsx'), 'utf8');
    assert.ok(src.includes('hasLocalByokKey'));
    assert.ok(src.includes('t.app.connectModels'));
  });

  it('guards cold-start model loading state before showing no-models messages and treats error as finished loading', async () => {
    for (const relPath of [
      'web/src/components/agent/AgentModelPicker.tsx',
      'web/src/components/home/HomeView.tsx',
      'web/src/components/agent/AgentPanel.tsx',
    ]) {
      const src = await readFile(path.join(REPO_ROOT, relPath), 'utf8');
      assert.ok(src.includes('modelsLoading'), `${relPath} should track modelsLoading`);
      assert.ok(
        src.includes("modelsStatus !== 'error' && (!modelsLoaded || modelsStatus === 'loading' || modelsStatus === 'idle')"),
        `${relPath} should treat modelsStatus === 'error' as finished loading`,
      );
      assert.ok(src.includes('正在加载模型…'), `${relPath} should show zh loading copy`);
      assert.ok(src.includes('Loading models…'), `${relPath} should show en loading copy`);
    }
  });

  it('sanitizes raw HTTP 429/409 errors and embedded JSON in agent summaries and uses plain canvas conflict copy (OPEND-7399, OPEND-7412)', async () => {
    const raw429 = 'OpenDesign video submit HTTP 429: {"error":"video_concurrency_limit_exceeded"}';
    const tool429 = formatAgentToolSummary({ tool: 'opentv_run_workflow', summary: raw429 }, true);
    assert.ok(tool429 && !tool429.includes('HTTP 429') && !tool429.includes('video_concurrency_limit_exceeded'));
    assert.match(tool429!, /视频并发已满.*未扣费/);

    const err429 = formatConsumerAgentError(raw429, true);
    assert.ok(!err429.summary.includes('HTTP 429'));
    assert.equal(err429.detail, raw429);

    const prefixedJson = 'Built workflow (6 nodes) {"canvas":{"schemaVersion":1,"nodes":[1,2,3,4,5,6],"edges":[1,2,3,4,5]}}';
    assert.equal(
      formatAgentToolSummary({ tool: 'opentv_batch_build_workflow', summary: prefixedJson }, true),
      '6 个节点 · 5 条连线',
    );
    assert.equal(
      formatAgentToolSummary(
        { tool: 'opentv_batch_build_workflow', summary: 'Built workflow (6 nodes) {"canvas":{"schemaVersion":1' },
        true,
      ),
      undefined,
    );

    const conflictZh = mediaLimitMessage('CANVAS_REVISION_CONFLICT', true)!;
    const conflictEn = mediaLimitMessage('CANVAS_REVISION_CONFLICT', false)!;
    assert.ok(!conflictZh.includes('后台任务更新'));
    assert.match(conflictZh, /未生效.*最新画布.*再试一次/);
    assert.ok(!conflictEn.toLowerCase().includes('background task'));
    assert.match(conflictEn, /not applied.*latest canvas/i);

    const runtimeSrc = await readFile(path.join(REPO_ROOT, 'server/agents/runtime.ts'), 'utf8');
    assert.ok(runtimeSrc.includes('面向创作者沟通规范'));
    assert.ok(!runtimeSrc.includes('简明汇报实际产物、节点 ID、媒体路径与下一步建议'));
  });
});
