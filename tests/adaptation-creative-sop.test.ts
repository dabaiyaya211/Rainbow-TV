import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import {
  buildBreakdownSystemPrompt,
  buildDraftUserPayload,
  buildScreenwritingSystemPrompt,
  buildSuggestionsSystemPrompt,
  loadCreativeSopBundle,
} from '../server/remake/creative-sop.ts';
import type { RemakeService } from '../server/remake/service.ts';
import type { AdaptAnalysis } from '../shared/remake-types.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-sop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return new ProjectStore(root);
}

test('shared creative SOP skill and reference manuals load without rigid 4-6s or 18-char caps', () => {
  const bundle = loadCreativeSopBundle();
  assert.ok(bundle.skillMarkdown.length > 200, 'Expected SKILL.md to load');
  assert.ok(bundle.breakdownSop.length > 200, 'Expected breakdown-sop.md to load');
  assert.ok(bundle.screenwritingSop.length > 200, 'Expected screenwriting-sop.md to load');
  assert.ok(bundle.directorSop.length > 200, 'Expected director-sop.md to load');

  // Verify Agent SKILL.md and backend prompt builders share general causality rules
  // without leaking specific test-case answers into generic prompts.
  for (const text of [bundle.skillMarkdown, buildBreakdownSystemPrompt(), buildSuggestionsSystemPrompt()]) {
    assert.match(text, /反常|触发动作/);
    assert.match(text, /反应/);
    assert.match(text, /悬念/);
    assert.doesNotMatch(text, /证人名单|密室合同|摸猫|撸猫|流浪猫/);
  }

  const screenwritingPrompt = buildScreenwritingSystemPrompt({
    liveAction: true,
    aspectRatio: '9:16',
    targetCharCount: 3,
    shotCount: 6,
  });
  assert.match(screenwritingPrompt, /人物动机/);
  assert.match(screenwritingPrompt, /可见反应/);
  assert.match(screenwritingPrompt, /嘴唇闭合|闭嘴/);
  assert.match(screenwritingPrompt, /customDirection/);
  assert.match(screenwritingPrompt, /1-3 个|单一场景/);
  assert.match(screenwritingPrompt, /严格输出 6 个镜头/);
  const automatic = buildScreenwritingSystemPrompt({
    liveAction: true, aspectRatio: '16:9', targetCharCount: 1, shotCount: 'auto',
  });
  assert.match(automatic, /自行决定镜数/);
  assert.match(automatic, /每镜只有一个 speakerName/);
  assert.doesNotMatch(automatic, /严格输出 .*个镜头/);
  assert.doesNotMatch(screenwritingPrompt, /证人名单|密室合同|摸猫|撸猫|流浪猫/);
  assert.doesNotMatch(screenwritingPrompt, /4-6\s*秒|4–6\s*秒|18\s*字|≤\s*18/);
  assert.doesNotMatch(bundle.skillMarkdown, /≤\s*18–20/);
});

test('prompt builders read live changes from the shared skill directory (single source of truth)', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-skill-override-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'references'), { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), '---\nname: test\n---\n# Master SOP');
  await writeFile(path.join(dir, 'references', 'breakdown-sop.md'), 'CUSTOM_BREAKDOWN_RULE_ALPHA');
  await writeFile(path.join(dir, 'references', 'screenwriting-sop.md'), 'CUSTOM_SCREENWRITING_RULE_BETA');
  await writeFile(path.join(dir, 'references', 'director-sop.md'), 'CUSTOM_DIRECTOR_RULE_GAMMA');

  assert.match(buildBreakdownSystemPrompt({ skillDir: dir }), /CUSTOM_BREAKDOWN_RULE_ALPHA/);
  assert.match(buildSuggestionsSystemPrompt({ skillDir: dir }), /CUSTOM_BREAKDOWN_RULE_ALPHA/);
  assert.match(buildSuggestionsSystemPrompt({ skillDir: dir }), /CUSTOM_SCREENWRITING_RULE_BETA/);

  const draftPrompt = buildScreenwritingSystemPrompt({
    liveAction: false,
    aspectRatio: '16:9',
    targetCharCount: 2,
    shotCount: 5,
    durationGuidance: 'INJECTED_TIMING_GUIDANCE_12S',
    skillDir: dir,
  });
  assert.match(draftPrompt, /CUSTOM_SCREENWRITING_RULE_BETA/);
  assert.match(draftPrompt, /CUSTOM_DIRECTOR_RULE_GAMMA/);
  assert.match(draftPrompt, /INJECTED_TIMING_GUIDANCE_12S/);
});

test('draft user payload preserves causality beats including keyLine and distinguishes keep vs custom redirect', () => {
  const analysis: AdaptAnalysis = {
    id: 'adapt-cat',
    sourceKind: 'story',
    sourceTitle: '冷面反派摸猫',
    aspectRatio: '9:16',
    modelUsed: 'mock',
    logline: '众人畏惧冷面大佬，他却暗中温柔抚摸流浪猫，令同伴起疑其真实身份。',
    viralFormula: {
      openingHook: '众人畏惧冷酷男主，建立高危人设',
      coreConflict: '冷酷人设与温柔摸猫举动形成强烈反差',
      turningPoint: '同伴撞见反常温柔动作后眼神一滞，开始怀疑男主真实身份',
      pacingNote: '动作起手后紧接目击者反应特写',
    },
    characters: [
      { id: 'char_1', name: '冷面男主', archetype: '反差主角', appearance: '黑风衣', motivation: '隐藏真实身份', arc: '冷酷到微露温柔' },
      { id: 'char_2', name: '同伴', archetype: '怀疑目击者', appearance: '夹克', motivation: '试探男主底细', arc: '畏惧到起疑' },
    ],
    relationships: [
      { from: 'char_2', to: 'char_1', label: '畏惧起疑', tension: '撞见反常温柔动作后怀疑其并非真反派' },
    ],
    beats: [
      {
        index: 1,
        timeRange: '00:00–00:05',
        durationSec: 5,
        stage: 'hook',
        summary: '冷面男主路过走廊，众人纷纷低头避让',
        camera: '中景跟拍',
        emotion: '压迫紧张',
        keyLine: '别看他眼睛，那是真狠人。',
      },
      {
        index: 2,
        timeRange: '00:05–00:10',
        durationSec: 5,
        stage: 'twist',
        summary: '男主停在墙角蹲身轻抚流浪猫，同伴在门后僵住',
        camera: '近景切反应特写',
        emotion: '反差起疑',
        keyLine: '他根本不是档案里那个人。',
      },
    ],
    suggestions: [
      {
        id: 'sug_1',
        title: '冷面总监暗中护老人',
        genreTag: '都市职场反差',
        hookPitch: '全公司怕到发抖的裁员总监，背地里替保洁老人捡药引发下属怀疑其真实身份',
        characterShifts: ['冷面男主 → 裁员总监', '同伴 → 贴身助理'],
        keptStructure: '保留『众人忌惮→反常温柔小动作→同伴起疑身份』的反差悬念因果链',
        visualStyle: '写实都市质感',
        recommendedKind: 'short-drama',
        recommendedVideoModel: 'opendesign:happywan',
      },
    ],
    createdAt: '2026-12-16T00:00:00.000Z',
  };

  const keepPayload = buildDraftUserPayload({
    analysis,
    selectedSuggestion: analysis.suggestions[0],
    customDirection: '',
    useCustomOnly: false,
    targetStyle: '写实都市质感',
    shotCount: 6,
    aspectRatio: '9:16',
  }) as {
    referenceAnalysis: { beats: Array<{ keyLine?: string; timeRange?: string }> };
    adaptationIntent: { mode: string; causalityRule: string };
  };

  assert.equal(keepPayload.referenceAnalysis.beats[0].keyLine, '别看他眼睛，那是真狠人。');
  assert.equal(keepPayload.referenceAnalysis.beats[1].keyLine, '他根本不是档案里那个人。');
  assert.equal(keepPayload.referenceAnalysis.beats[0].timeRange, '00:00–00:05');
  assert.equal(keepPayload.adaptationIntent.mode, 'keep_core_causality_in_new_world');
  assert.match(keepPayload.adaptationIntent.causalityRule, /反常\/触发动作/);

  const redirectPayload = buildDraftUserPayload({
    analysis,
    selectedSuggestion: undefined,
    customDirection: '彻底改成古风密室反杀喜剧，不要温柔反差，改成主角故意演蠢诱敌',
    useCustomOnly: true,
    targetStyle: '古风实拍',
    shotCount: 6,
    aspectRatio: '9:16',
  }) as { adaptationIntent: { mode: string; causalityRule: string } };
  assert.equal(redirectPayload.adaptationIntent.mode, 'user_custom_redirect');
  assert.match(redirectPayload.adaptationIntent.causalityRule, /customDirection/);
});

test('AdaptService analyzeReference and draftScript inject shared Skill SOP and preserve keyLine end-to-end', async (t) => {
  const store = await fixture(t);
  const service = new AdaptService(
    store,
    { listModels: async () => [] } as unknown as ProviderService,
    { capabilities: async () => ({ videoModel: 'opendesign:happywan', audioModel: 'opendesign:byteplus-tts-2' }) } as RemakeService,
  );

  const captured: Array<{ system: string; user: string }> = [];
  (service as unknown as {
    generate: (messages: Array<{ role: string; content: string }>) => Promise<{ data: Record<string, unknown>; modelUsed: string }>;
  }).generate = async (messages) => {
    const system = messages.find((m) => m.role === 'system')?.content ?? '';
    const user = messages.find((m) => m.role === 'user')?.content ?? '';
    captured.push({ system, user });

    if (captured.length === 1) {
      return {
        modelUsed: 'mock-vlm',
        data: {
          sourceTitle: '冷面反派摸猫',
          logline: '众人畏惧冷酷男主，他却温柔摸猫令同伴起疑身份。',
          viralFormula: {
            openingHook: '众人畏惧避让',
            coreConflict: '冷酷人设与温柔摸猫反差',
            turningPoint: '同伴目睹反常动作开始怀疑身份',
            pacingNote: '动作紧接目击者反应特写',
          },
          characters: [
            { id: 'char_1', name: '沈默', archetype: '冷面主角', appearance: '黑大衣', motivation: '藏住真实来历', arc: '冷峻到流露温柔' },
            { id: 'char_2', name: '阿杰', archetype: '怀疑同伴', appearance: '皮夹克', motivation: '摸清沈默底细', arc: '畏惧到起疑' },
          ],
          relationships: [
            { from: 'char_2', to: 'char_1', label: '畏惧起疑', tension: '见他温柔摸猫后怀疑他并非传闻中的冷血杀手' },
          ],
          beats: [
            { index: 1, timeRange: '00:00–00:05', durationSec: 5, stage: 'hook', summary: '走廊众人低头让路', camera: '中景跟拍', emotion: '压迫', keyLine: '别惹沈默。' },
            { index: 2, timeRange: '00:05–00:10', durationSec: 5, stage: 'twist', summary: '沈默蹲身轻抚流浪猫，阿杰愣在门边', camera: '特写切反应', emotion: '反差起疑', keyLine: '他手腕上根本没那道疤。' },
          ],
          suggestions: [
            {
              id: 'sug_1',
              title: '冷血空降总监的秘密',
              genreTag: '现代职场反差',
              hookPitch: '全司惧怕的冷血总监背地里蹲身替保洁老人捡药，助理起疑其真实身份',
              characterShifts: ['沈默 → 陆沉', '阿杰 → 林舟'],
              keptStructure: '保留『众人忌惮→反常温柔动作→同伴起疑身份』因果链',
              visualStyle: '真人实拍 · 自然光影、真实布景、连贯动作',
              recommendedKind: 'short-drama',
            },
          ],
        },
      };
    }

    return {
      modelUsed: 'mock-writer',
      data: {
        adaptedTitle: '冷血总监的秘密',
        logline: '全司惧怕的裁员总监暗中替老人捡药，助理察觉他并非真冷血。',
        characters: [
          { id: 'c1', name: '陆沉', role: '主角', sourceCharacterName: '沈默', description: '表面冷酷实则另有隐情', visualPrompt: 'Photorealistic portrait', voiceStyle: '低沉克制' },
          { id: 'c2', name: '林舟', role: '怀疑者', sourceCharacterName: '阿杰', description: '敏锐的贴身助理', visualPrompt: 'Photorealistic portrait', voiceStyle: '警觉年轻男声' },
        ],
        scenes: [
          { id: 's1', name: '写字楼走廊', description: '冷色调办公走廊', visualPrompt: 'Photorealistic office hallway' },
        ],
        shots: [
          {
            index: 1,
            title: '走廊避让',
            sceneId: 's1',
            characterIds: ['c1', 'c2'],
            durationSec: 5,
            stage: 'hook',
            tensionScore: 80,
            camera: '中景跟拍',
            visualPrompt: 'Office hallway, employees stepping aside',
            motionPrompt: 'Lu Chen walks calmly forward while colleagues freeze and step back; silent observers keep mouths closed.',
            dialogue: '',
            speakerName: '',
          },
          {
            index: 2,
            title: '反常蹲身与起疑',
            sceneId: 's1',
            characterIds: ['c1', 'c2'],
            durationSec: 6,
            stage: 'twist',
            tensionScore: 88,
            camera: '近景切反应特写',
            visualPrompt: 'Lu Chen kneeling gently by dropped medicine bottle as Lin Zhou watches from doorway',
            motionPrompt: 'Lu Chen softly picks up the pills and hands them over; camera cuts to Lin Zhou stiffening in suspicion, only Lin Zhou speaks softly while Lu Chen keeps mouth closed.',
            dialogue: '他根本不是总部派来的那个人。',
            speakerName: '林舟',
          },
        ],
      },
    };
  };

  const { analysis } = await service.analyzeReference({
    storyText: '众人皆怕冷面男主沈默，他却在无人的走廊蹲下温柔抚摸流浪猫，门后的同伴阿杰眼神一滞，开始怀疑他的真实身份。',
    title: '冷面反派摸猫',
  });
  assert.equal(captured.length, 1);
  assert.match(captured[0].system, /拉片拆解 SOP/);
  assert.ok(captured[0].system.includes(loadCreativeSopBundle().breakdownSop));

  const draft = await service.draftScript({
    analysisId: analysis.id,
    suggestionId: analysis.suggestions[0].id,
    shotCount: 4,
  });
  assert.equal(captured.length, 2);
  assert.match(captured[1].system, /编剧 SOP/);
  assert.match(captured[1].system, /导演与表演调度 SOP/);
  assert.match(captured[1].system, /多人正脸同框防口型漂移/);
  assert.match(captured[1].user, /他手腕上根本没那道疤/);
  assert.match(captured[1].user, /keep_core_causality_in_new_world/);
  assert.equal(draft.shots[1].dialogue, '他根本不是总部派来的那个人。');
});

test('a quiet solo story can finish without an invented adversary or a forced cliffhanger', async t => {
  const store = await fixture(t);
  const calls: string[] = [];
  const service = new AdaptService(store, { listModels: async () => [] } as unknown as ProviderService,
    { capabilities: async () => ({}) } as unknown as RemakeService, {
      async generate(messages) {
        calls.push(String(messages[1].content));
        return { modelUsed: 'test', data: {
          characters: [{ id: 'c1', name: '方师傅' }],
          beats: [{ summary: '最后一只风筝飞起来了。', stage: 'resolution' }],
          scenes: [{ id: 's1', name: '海滩' }],
          shots: [{ title: '放线', characterIds: ['c1'], sceneId: 's1', stage: 'resolution' }],
        } };
      },
    });
  const { analysis } = await service.analyzeReference({ storyText: '木匠独自在海滩放风筝。' });
  assert.equal(analysis.characters.length, 1);
  assert.deepEqual(analysis.relationships, []);
  assert.equal(analysis.viralFormula.turningPoint, '');
  const customDirection = '结尾风筝飞起来，不要续集。';
  const draft = await service.draftScript({ analysisId: analysis.id, useCustomOnly: true, customDirection, shotCount: 'auto' });
  assert.equal(JSON.parse(calls[1]).shotCount, 'auto');
  assert.equal(JSON.parse(calls[1]).customDirection, customDirection);
  assert.doesNotMatch(calls[1], /反杀|核心对手|身份怀疑|证人名单|冷面男主/);
  assert.equal(draft.shots[0].stage, 'resolution');
  const wf = await service.buildWorkflow({ analysisId: analysis.id, draft });
  assert.equal(wf.characters.length, 1);
  assert.equal(wf.shots[0].stage, 'resolution');
});
