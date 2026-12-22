import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assignAnonIds,
  extractProbeTask,
  parseAttribution,
  parseBlindChoice,
  runProbeCycle,
} from '../lib/probe.js';

function fakeStream(text, finish = { kind: 'stop' }) {
  return (async function* () {
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: finish };
  })();
}

test('extractProbeTask strips system reminders and ignores continuation words', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { content: '<system-reminder>meta</system-reminder>请重构 lib/parser.js 的错误分类逻辑并补测试' } },
    { seq: 2, type: 'user/message', data: { content: '继续' } },
    { seq: 3, type: 'user/message', data: { content: 'please continue working on the task' } },
  ];
  assert.equal(extractProbeTask(events), '请重构 lib/parser.js 的错误分类逻辑并补测试');
});

test('extractProbeTask ignores synthetic host checks and prefers proposal-relevant user turns', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { content: '帮我调研一下 GitHub 上有没有 harness2 的 DSH 移植版插件' } },
    { seq: 2, type: 'user/message', data: { content: '我们顺便再看一下 npm 发布包名要怎么规划' } },
    { seq: 3, type: 'user/message', data: { content: '<system-reminder>time</system-reminder>Speckit 完成检查拦截：你本轮修改了实现代码，但 specs/002-agy-skill-sync/tasks.md 仍有未勾选项' } },
  ];
  const proposals = [
    { title: 'DSH plugin scout', cue: 'when checking harness2 DSH plugin ports on GitHub', rationale: 'plugin discovery workflow' },
  ];
  assert.equal(
    extractProbeTask(events, { proposals }),
    '帮我调研一下 GitHub 上有没有 harness2 的 DSH 移植版插件',
  );
  // Without proposal keywords, still skips the synthetic Speckit gate message.
  assert.equal(extractProbeTask(events), '我们顺便再看一下 npm 发布包名要怎么规划');
});

test('assignAnonIds is deterministic per seed and hides raw labels', () => {
  const entries = [
    { key: 'base', title: 'unmodified-base', output: 'base out' },
    { key: 'cand1', title: 'skill one', output: 'cand1 out' },
    { key: 'cand2', title: 'rule two', output: 'cand2 out' },
  ];
  const first = assignAnonIds(entries, 'seed-42');
  const second = assignAnonIds(entries, 'seed-42');
  assert.deepEqual(first.idMap, second.idMap);
  assert.deepEqual(Object.keys(first.idMap).sort(), ['A', 'B', 'C']);
  assert.deepEqual(Object.values(first.idMap).sort(), ['base', 'cand1', 'cand2']);
});

test('parseBlindChoice and parseAttribution enforce strict fail-closed rules', () => {
  assert.deepEqual(parseBlindChoice('{"choice":"b","why":"clearer"}', ['A', 'B']).choice, 'B');
  assert.throws(() => parseBlindChoice('{"choice":"Z"}', ['A', 'B']), /invalid-blind-choice-id/);
  assert.throws(() => parseBlindChoice('not json', ['A', 'B']), /invalid-blind-choice-json/);

  const cands = [{ key: 'cand1', title: 'Verify outputs' }];
  // Base won => even if attribution says helped, adopt MUST be false.
  const baseWon = parseAttribution(
    JSON.stringify({
      decisions: [{ title: 'Verify outputs', verdict: 'helped', confidence: 0.99, reason: 'nice' }],
      summary: 'base won anyway',
    }),
    cands,
    { winnerKey: 'base' },
  );
  assert.equal(baseWon.decisions[0].adopt, false);

  // Confounded verdict => adopt MUST be false.
  const confounded = parseAttribution(
    JSON.stringify({
      decisions: [{ title: 'Verify outputs', verdict: 'confounded', confidence: 0.95, reason: 'mixed' }],
    }),
    cands,
    { winnerKey: 'cand1' },
  );
  assert.equal(confounded.decisions[0].adopt, false);

  // Unknown verdict string => coerced to confounded, adopt false.
  const unknown = parseAttribution(
    JSON.stringify({
      decisions: [{ title: 'Verify outputs', verdict: 'awesome', confidence: 0.9, reason: 'x' }],
    }),
    cands,
    { winnerKey: 'cand1' },
  );
  assert.equal(unknown.decisions[0].verdict, 'confounded');
  assert.equal(unknown.decisions[0].adopt, false);

  // Winner is cand1 and verdict helped => adopt true.
  const helped = parseAttribution(
    JSON.stringify({
      decisions: [{ title: 'Verify outputs', verdict: 'helped', confidence: 0.88, reason: 'better check' }],
    }),
    cands,
    { winnerKey: 'cand1' },
  );
  assert.equal(helped.decisions[0].adopt, true);
});

test('runProbeCycle keeps Step A blind (no base label or proposed change text) and skips non-probeable kinds', async () => {
  const skipped = await runProbeCycle({
    task: 'A substantive coding task for testing.',
    proposals: [{ kind: 'memory-lead', title: 'Fact', cue: 'when reading', content: 'Repo uses Node 24.' }],
    provider: 'p',
    model: 'm',
    stream: () => fakeStream('should not run'),
  });
  assert.equal(skipped.status, 'skipped');

  const seenCalls = [];
  const proposals = [
    {
      track: 'INV',
      kind: 'tool-guidance',
      title: 'Check schema first',
      cue: 'before patching yaml config',
      content: 'SECRET_EDIT_MARKER_XYZ: Read schema keys before editing config files.',
    },
  ];
  const seed = 'fixed-seed-check';
  const expectedMap = assignAnonIds(
    [
      { key: 'base', title: 'unmodified-base', output: '' },
      { key: 'cand1', title: 'Check schema first', output: '' },
    ],
    seed,
  ).idMap;
  const candAnonId = Object.keys(expectedMap).find((id) => expectedMap[id] === 'cand1');

  const result = await runProbeCycle({
    task: 'Explain how to patch a YAML plugin config safely.',
    proposals,
    provider: 'p',
    model: 'm',
    sessionId: 's1',
    seed,
    stream: (opts) => {
      seenCalls.push(opts);
      if (opts.purpose === 'harness-evo-probe') {
        return fakeStream(opts.system.includes('SECRET_EDIT_MARKER_XYZ') ? 'CAND_OUTPUT' : 'BASE_OUTPUT');
      }
      if (opts.purpose === 'harness-evo-blind-select') {
        const prompt = opts.messages[0].content[0].text;
        // Must NOT leak identity or proposed edit marker into blind selector prompt.
        assert.doesNotMatch(prompt, /SECRET_EDIT_MARKER_XYZ/);
        assert.doesNotMatch(prompt, /\bBaseline\b|\bCandidate\b/i);
        return fakeStream(JSON.stringify({ choice: candAnonId, why: 'more structured safety check' }));
      }
      if (opts.purpose === 'harness-evo-attribution') {
        return fakeStream(
          JSON.stringify({
            decisions: [
              {
                title: 'Check schema first',
                verdict: 'helped',
                confidence: 0.9,
                reason: 'added schema inspection step',
              },
            ],
            summary: 'candidate improved process',
          }),
        );
      }
      throw new Error(`unexpected purpose: ${opts.purpose}`);
    },
  });

  assert.equal(result.status, 'succeeded');
  assert.equal(result.winnerKey, 'cand1');
  assert.equal(result.decisions[0].adopt, true);
  assert.equal(result.decisions[0].verdict, 'helped');
  assert.ok(seenCalls.some((c) => c.purpose === 'harness-evo-blind-select'));
  assert.ok(seenCalls.some((c) => c.purpose === 'harness-evo-attribution'));
});
