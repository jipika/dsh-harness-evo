import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply } from '../index.js';
import { HarnessEvo, SECTION_NAME, SECTION_ORDER } from '../lib/engine.js';

function fakeStream(text, finish = { kind: 'stop' }) {
  return (async function* () {
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: finish };
  })();
}

function makeSession(id, cwd, events) {
  return {
    id,
    seq: events.length ? events[events.length - 1].seq : 0,
    header: { id, cwd, origin: 'interactive' },
    requestContext: () => ({ provider: 'mock-provider', model: 'mock-model', cwd }),
    snapshotEvents: () => events,
  };
}

function makeHost({ streamImpl } = {}) {
  const sections = [];
  const listeners = new Map();
  const tools = [];
  const skillsRegistered = [];
  const effects = [];
  const mockSkillsService = {
    register(def) {
      skillsRegistered.push(def);
      return () => {
        const idx = skillsRegistered.indexOf(def);
        if (idx >= 0) skillsRegistered.splice(idx, 1);
      };
    },
  };
  const mockToolsService = {
    register(def) {
      tools.push(def);
      return () => {
        const idx = tools.indexOf(def);
        if (idx >= 0) tools.splice(idx, 1);
      };
    },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { stream: streamImpl || (() => fakeStream('{"summary":"ok","proposals":[]}')) },
    systemPrompt: {
      section(def) {
        sections.push(def);
      },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    inject(names, cb) {
      // Simulate DSH 0.3 soft-inject: services live on callback arg, NOT outer ctx.
      const sub = {};
      if (names.includes('tools')) sub.tools = mockToolsService;
      if (names.includes('skills')) sub.skills = mockSkillsService;
      cb(sub);
    },
    effect(fn) {
      effects.push(fn);
    },
    get() {
      return undefined;
    },
  };
  return { ctx, sections, listeners, tools, skillsRegistered, effects };
}

test('plugin registers section at order 9600 with interpolate:false and soft-injects tool + skills', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-evo-e2e-'));
  try {
    const host = makeHost();
    apply(host.ctx, { dataDir: dir });

    assert.equal(host.sections.length, 1);
    assert.equal(host.sections[0].name, SECTION_NAME);
    assert.equal(host.sections[0].order, 9600);
    assert.equal(SECTION_ORDER, 9600);
    assert.equal(host.sections[0].interpolate, false);
    assert.equal(host.tools.length, 1);
    assert.equal(host.tools[0].name, 'harness_evo');

    const status = await host.tools[0].execute({ action: 'status' }, { agent: { id: 's1' } });
    assert.equal(status.sectionOrder, 9600);
    assert.equal(status.interpolate, false);
    assert.equal(status.autoApply.prompt, false);
    assert.equal(status.autoApply.skills, false);

    // Wait for async ready/dispose effect before cleaning temp dir.
    const cleanup = await host.effects[0]();
    await cleanup();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('friction gate skips smooth turns, respects card-summon guard, and tracks multiple sessions safely', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-evo-multi-'));
  const summonFile = path.join(dir, 'summons.json');
  try {
    await writeFile(summonFile, JSON.stringify({ 'sess-summoned': { name: 'CardA' } }), 'utf8');
    let llmCalls = 0;
    const host = makeHost({
      streamImpl: (opts) => {
        llmCalls += 1;
        if (opts.purpose === 'harness-evo-reflect-inv') {
          return fakeStream(
            JSON.stringify({
              summary: 'found friction',
              proposals: [
                {
                  kind: 'skill',
                  scope: 'global',
                  title: 'Verify config schema',
                  cue: 'before editing yaml plugin patch files',
                  skillName: 'verify-yaml-schema',
                  content: 'Read schema definitions and confirm valid keys before writing patch YAML.',
                  rationale: 'two tool errors happened',
                  confidence: 0.9,
                },
                {
                  kind: 'memory-lead',
                  scope: 'domain',
                  title: 'Project runs Node 24',
                  cue: 'when checking runtime version',
                  content: 'Save fact to dsh-memory: local project uses Node 24.',
                  rationale: 'fact discovered',
                  confidence: 0.8,
                },
              ],
            }),
          );
        }
        if (opts.purpose === 'harness-evo-reflect-dom') {
          return fakeStream(JSON.stringify({ summary: 'no dom issue', proposals: [] }));
        }
        if (opts.purpose === 'harness-evo-probe') return fakeStream('probe output');
        if (opts.purpose === 'harness-evo-blind-select') {
          return fakeStream(JSON.stringify({ choice: 'A', why: 'clean' }));
        }
        return fakeStream(
          JSON.stringify({
            decisions: [{ title: 'Verify config schema', verdict: 'confounded', confidence: 0.5, reason: 'unclear' }],
          }),
        );
      },
    });

    const loop = new HarnessEvo(host.ctx, {
      dataDir: dir,
      cardSummonStatePath: summonFile,
      autoMode: 'friction',
      autoApply: { prompt: true, skills: false, minConfidence: 0.6 },
      reflection: { cooldownMs: 0, tracks: ['INV', 'DOM'], maxProposalsPerTrack: 2, maxProposalsTotal: 3 },
    });
    await loop.ready;

    // 1. Smooth turn -> skipped by friction gate.
    const smoothSess = makeSession('sess-smooth', '/work/proj-a', [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { content: '帮我解释一下这个函数的作用是什么' } },
      { seq: 3, type: 'assistant/message', data: { message: { content: '解释如下' } } },
      { seq: 4, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: 'a.js' } },
      { seq: 5, type: 'tool/result', data: { callId: 'c1', message: { content: 'ok' } } },
      { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const smoothRes = await loop.run(smoothSess, 'friction');
    assert.equal(smoothRes.status, 'skipped');
    assert.equal(smoothRes.reason, 'no-friction-signal');
    assert.equal(llmCalls, 0);

    // 2. Card-summon active session -> skipped and promptText empty.
    const summonedSess = makeSession('sess-summoned', '/work/proj-a', [
      { seq: 1, type: 'user/message', data: { content: '不对，重新来，这段太长了' } },
      { seq: 2, type: 'assistant/message', data: { message: { content: 'ok' } } },
    ]);
    loop.rememberSession(summonedSess);
    assert.equal(loop.promptText({ sessionId: 'sess-summoned', variables: { cwd: '/work/proj-a' } }), '');
    const summonRes = await loop.run(summonedSess, 'friction');
    assert.equal(summonRes.status, 'skipped');
    assert.equal(summonRes.reason, 'card-summon-active');

    // 3. Multi-session map: two sessions tracked without clobbering.
    const sessA = makeSession('sess-a', '/work/proj-a', [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { content: '请检查并修复 plugin 配置错误' } },
      { seq: 3, type: 'tool/call', data: { callId: 'e1', name: 'edit', arguments: 'p.yml' } },
      { seq: 4, type: 'tool/result', data: { callId: 'e1', error: { name: 'Err', code: 'BAD' }, message: { isError: true, content: 'bad key 1' } } },
      { seq: 5, type: 'tool/call', data: { callId: 'e2', name: 'edit', arguments: 'p.yml' } },
      { seq: 6, type: 'tool/result', data: { callId: 'e2', error: { name: 'Err', code: 'BAD' }, message: { isError: true, content: 'bad key 2' } } },
      { seq: 7, type: 'assistant/message', data: { message: { content: 'fixed' } } },
      { seq: 8, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const sessB = makeSession('sess-b', '/work/proj-b', []);
    loop.rememberSession(sessA);
    loop.rememberSession(sessB);
    assert.equal(loop.sessionFor('sess-a').id, 'sess-a');
    assert.equal(loop.sessionFor('sess-b').id, 'sess-b');

    const resA = await loop.run(sessA, 'friction');
    assert.equal(resA.status, 'succeeded');
    assert.equal(resA.lessons.length, 2);
    // Confounded verdict and autoApply.skills=false keep skill candidate.
    const skillLesson = loop.store.lessons.find((l) => l.kind === 'skill');
    assert.equal(skillLesson.status, 'candidate');
    assert.equal(skillLesson.verdict, 'confounded');

    // memory-lead must NOT be activatable into always-on section.
    const leadLesson = loop.store.lessons.find((l) => l.kind === 'memory-lead');
    assert.equal(loop.activate(leadLesson, 'manual').ok, false);
    assert.equal(loop.exportDrafts('proj-a').memoryLeads.length, 1);

    // Register skills via soft-injected service when manually activated.
    loop.setSkillsService(host.ctx.skills); // undefined on outer ctx, pass directly like inject callback
    const mockSkills = {
      list: [],
      register(def) {
        this.list.push(def);
        return () => {
          this.list = this.list.filter((d) => d !== def);
        };
      },
    };
    loop.setSkillsService(mockSkills);
    assert.equal(loop.activate(skillLesson, 'human-review').ok, true);
    assert.equal(mockSkills.list.length, 1);
    assert.equal(mockSkills.list[0].name, 'verify-yaml-schema');

    // Frozen prompt per session preserves prefix cache until explicitly refreshed.
    const sessC = makeSession('sess-c', '/work/proj-a', []);
    loop.rememberSession(sessC);
    const firstPrompt = loop.promptText({ sessionId: 'sess-c', variables: { cwd: '/work/proj-a' } });
    assert.match(firstPrompt, /\[skill:verify-yaml-schema\]/);

    const extra = loop.store.addLesson({
      track: 'DOM',
      kind: 'prompt',
      domain: 'proj-a',
      title: 'Extra standing rule',
      cue: 'after writing patch files',
      content: 'Validate YAML syntax with a parser before stating the edit is complete.',
      status: 'active',
      verdict: 'helped',
    });
    const stillFrozen = loop.promptText({ sessionId: 'sess-c', variables: { cwd: '/work/proj-a' } });
    assert.equal(stillFrozen, firstPrompt);
    assert.doesNotMatch(stillFrozen, /Extra standing rule/);

    loop.refreshSessionPrompt('sess-c');
    const refreshed = loop.promptText({ sessionId: 'sess-c', variables: { cwd: '/work/proj-a' } });
    assert.match(refreshed, /Extra standing rule/);

    // Rollback restores deactivated lesson and disposes skill.
    assert.equal(loop.deactivate(skillLesson, 'pause').ok, true);
    assert.equal(mockSkills.list.length, 0);
    assert.equal(loop.rollback(skillLesson, 'undo pause').ok, true);
    assert.equal(skillLesson.status, 'active');
    assert.equal(mockSkills.list.length, 1);

    // Reject records reason for feedback loop and disposes skill.
    assert.equal(loop.reject(skillLesson, 'too narrow for global scope').ok, true);
    assert.equal(skillLesson.rejectReason, 'too narrow for global scope');
    assert.equal(mockSkills.list.length, 0);
    assert.ok(loop.store.rejectedForDomain('proj-a').some((l) => l.id === skillLesson.id));

    await loop.dispose();
    assert.equal(extra.status, 'active');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('autoApply.prompt activates deterministically on cand win + helped, holds on base win, and writes script-draft safely', async () => {
  const makeFixture = (pickCandidate) => {
    let capturedChoice = 'A';
    return makeHost({
      streamImpl: (opts) => {
        if (opts.purpose === 'harness-evo-reflect-inv') {
          return fakeStream(
            JSON.stringify({
              summary: 'repeated bash error',
              proposals: [
                {
                  kind: 'tool-guidance',
                  scope: 'domain',
                  title: 'Check file existence first',
                  cue: 'before reading dynamically constructed paths',
                  content: 'Verify generated path existence before issuing bulk read calls to avoid repeated ENOENT retries.',
                  rationale: 'two ENOENT errors',
                  confidence: 0.9,
                },
                {
                  kind: 'script-draft',
                  scope: 'domain',
                  title: 'Check report paths',
                  cue: 'before batch reading generated markdown reports',
                  scriptName: 'check_reports.py',
                  content: 'import pathlib\nprint(list(pathlib.Path("out").glob("*.md")))\n',
                  rationale: 'repeated missing file errors',
                  confidence: 0.85,
                },
              ],
            }),
          );
        }
        if (opts.purpose === 'harness-evo-probe') {
          return fakeStream(opts.system.includes('Verify generated path existence') ? 'UNIQUE_CAND_OUT' : 'UNIQUE_BASE_OUT');
        }
        if (opts.purpose === 'harness-evo-blind-select') {
          const prompt = opts.messages[0].content[0].text;
          const target = pickCandidate ? 'UNIQUE_CAND_OUT' : 'UNIQUE_BASE_OUT';
          const match = prompt.match(new RegExp(`Response ([A-Z]+):\\n${target}`));
          capturedChoice = match ? match[1] : 'A';
          return fakeStream(JSON.stringify({ choice: capturedChoice, why: 'deterministic pick' }));
        }
        return fakeStream(
          JSON.stringify({
            decisions: [
              { title: 'Check file existence first', verdict: 'helped', confidence: 0.85, reason: 'avoided missing-path error' },
            ],
          }),
        );
      },
    });
  };

  const events = [
    { seq: 1, type: 'user/message', data: { content: '<system-reminder>Time sampled</system-reminder>帮我批量读取生成目录里的报告并总结问题' } },
    { seq: 2, type: 'user/message', data: { content: 'Speckit 完成检查拦截：specs/002-agy-skill-sync/tasks.md 仍有未勾选项' } },
    { seq: 3, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: 'out/a.md' } },
    { seq: 4, type: 'tool/result', data: { callId: 'c1', error: { name: 'Err', code: 'ENOENT' }, message: { isError: true, content: 'missing' } } },
    { seq: 5, type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: 'out/b.md' } },
    { seq: 6, type: 'tool/result', data: { callId: 'c2', error: { name: 'Err', code: 'ENOENT' }, message: { isError: true, content: 'missing' } } },
    { seq: 7, type: 'assistant/message', data: { message: { content: 'done' } } },
  ];

  // Case 1: blind selector picks candidate + helped => active; script-draft saved & blocked from activate.
  const dir1 = await mkdtemp(path.join(os.tmpdir(), 'harness-evo-auto-win-'));
  try {
    const loop1 = new HarnessEvo(makeFixture(true).ctx, {
      dataDir: dir1,
      autoApply: { prompt: true, skills: false, minConfidence: 0.7 },
      reflection: { cooldownMs: 0, tracks: ['INV'], maxProposalsPerTrack: 2, maxProposalsTotal: 3 },
    });
    await loop1.ready;
    const res1 = await loop1.run(makeSession('sess-win', '/work/demo', events), 'manual', { force: true });
    assert.equal(res1.status, 'succeeded');
    assert.equal(res1.probe.winnerKey, 'cand1');
    const rule1 = loop1.store.lessons.find((l) => l.kind === 'tool-guidance');
    const draft1 = loop1.store.lessons.find((l) => l.kind === 'script-draft');
    assert.equal(rule1.status, 'active');
    assert.ok(draft1.draftPath);
    assert.equal(loop1.activate(draft1, 'manual').ok, false);
    assert.equal(loop1.exportDrafts('demo').scriptDrafts.length, 1);
    assert.doesNotMatch(rule1.evidence[0].excerpt, /<system-reminder>/);
  } finally {
    await rm(dir1, { recursive: true, force: true });
  }

  // Case 2: blind selector picks base => even with helped verdict, stays candidate.
  const dir2 = await mkdtemp(path.join(os.tmpdir(), 'harness-evo-auto-base-'));
  try {
    const loop2 = new HarnessEvo(makeFixture(false).ctx, {
      dataDir: dir2,
      autoApply: { prompt: true, skills: false, minConfidence: 0.7 },
      reflection: { cooldownMs: 0, tracks: ['INV'], maxProposalsPerTrack: 2, maxProposalsTotal: 3 },
    });
    await loop2.ready;
    const res2 = await loop2.run(makeSession('sess-base', '/work/demo', events), 'manual', { force: true });
    assert.equal(res2.status, 'succeeded');
    assert.equal(res2.probe.winnerKey, 'base');
    const rule2 = loop2.store.lessons.find((l) => l.kind === 'tool-guidance');
    assert.equal(rule2.status, 'candidate');
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
});

test('renderPrompt contract check with literal double braces in section and interpolate:false', async () => {
  // Check local DSH source contract (compiled lib or static check of TS source).
  let renderPrompt;
  try {
    ({ renderPrompt } = await import('/tmp/dsh-src/packages/core/system-prompt/lib/index.js'));
  } catch {
    renderPrompt = null;
  }
  if (renderPrompt) {
    const output = renderPrompt({
      sections: [
        { name: 'base', text: 'model={{model}}', interpolate: true },
        { name: SECTION_NAME, text: 'literal={{user}} {{中文}}', interpolate: false },
      ],
      contexts: [],
      variables: { provider: 'mock', model: 'm1', cwd: '/tmp' },
      tools: [],
    });
    assert.match(output, /model=m1/);
    assert.match(output, /literal=\{\{user\}\} \{\{中文\}\}/);
    return;
  }
  const { readFile } = await import('node:fs/promises');
  const src = await readFile('/tmp/dsh-src/packages/core/system-prompt/src/index.ts', 'utf8');
  assert.match(src, /section\.interpolate === false \? section\.text : interpolate/);
  assert.match(src, /DELIVERABLE_FILE_REFERENCES:\s*9000/);
  assert.match(src, /STRUCTURED_OUTPUT:\s*9900/);
});

test('dshMemory bridge handles pre-reflection dedup, shared summon guard, promote_to_memory, and guard denials', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-evo-membridge-'));
  try {
    const searchCalls = [];
    const writeCalls = [];
    let denyWrites = false;
    const mockMemoryService = {
      version: 1,
      search(query, opts) {
        searchCalls.push({ query, opts });
        return {
          ok: true,
          results: [{ file: 'topics/shell-pitfalls.md', text: '- [2026-12-22] curl with ? needs single quotes in zsh' }],
        };
      },
      async write(args, exec) {
        writeCalls.push({ args, exec });
        if (denyWrites) return { ok: false, decision: 'deny', error: '记忆条目含凭据，已拦截' };
        return { ok: true, path: `/mock-home/.dsh/memory/topics/${args.file || 'harness-lessons.md'}` };
      },
      isSummoned(sessionId) {
        return sessionId === 'sess-mem-summoned';
      },
    };

    const capturedPrompts = [];
    const host = makeHost({
      streamImpl: (opts) => {
        if (opts.purpose === 'harness-evo-reflect-inv') {
          capturedPrompts.push(opts.messages[0].content[0].text);
          return fakeStream(
            JSON.stringify({
              summary: 'short pitfall worth storing in dsh-memory',
              proposals: [
                {
                  kind: 'memory-lead',
                  scope: 'global',
                  title: 'Check speckit spec dir before toggling tasks',
                  cue: 'when speckit completion hook flags unchecked tasks',
                  content: 'Verify the flagged spec matches edited files before checking off tasks.',
                  memoryLayer: 'global',
                  memoryFile: 'harness-lessons.md',
                  rationale: 'unrelated old spec triggered hook',
                  confidence: 0.9,
                },
              ],
            }),
          );
        }
        return fakeStream(JSON.stringify({ summary: 'ok', proposals: [] }));
      },
    });
    const origInject = host.ctx.inject;
    host.ctx.inject = (names, cb) => {
      if (names.includes('dshMemory')) return cb({ dshMemory: mockMemoryService });
      return origInject(names, cb);
    };

    apply(host.ctx, {
      dataDir: dir,
      autoMode: 'friction',
      memoryBridge: { searchBeforeReflect: true, autoPromoteMemoryLeads: false },
      reflection: { cooldownMs: 0, tracks: ['INV'] },
    });
    const cleanup = await host.effects[0]();

    const status = await host.tools[0].execute({ action: 'status' }, { agent: { id: 'sess-x' } });
    assert.equal(status.memoryBridge.connected, true);
    assert.equal(status.memoryBridge.version, 1);

    // Shared summon guard from dshMemory blocks reflection and prompt injection.
    const summonedStatus = await host.tools[0].execute({ action: 'status' }, { agent: { id: 'sess-mem-summoned' } });
    assert.equal(summonedStatus.cardSummoned, true);

    const events = [
      { seq: 1, type: 'user/message', data: { content: '帮我检查 Speckit 拦截提醒和 zsh curl 报错' } },
      { seq: 2, type: 'tool/call', data: { callId: 't1', name: 'bash', arguments: 'curl a?b' } },
      { seq: 3, type: 'tool/result', data: { callId: 't1', error: { name: 'Err', code: 'FAIL' }, message: { isError: true, content: 'fail 1' } } },
      { seq: 4, type: 'tool/call', data: { callId: 't2', name: 'bash', arguments: 'curl c?d' } },
      { seq: 5, type: 'tool/result', data: { callId: 't2', error: { name: 'Err', code: 'FAIL' }, message: { isError: true, content: 'fail 2' } } },
      { seq: 6, type: 'assistant/message', data: { message: { content: 'done' } } },
    ];
    const sess = makeSession('sess-bridge', '/work/demo', events);
    for (const listener of host.listeners.get('session/event') || []) {
      listener(sess, { seq: 1, type: 'turn/start', data: { turn: 1 } });
    }
    const reflectRes = await host.tools[0].execute({ action: 'reflect', force: true }, { agent: { id: 'sess-bridge', session: sess } });
    assert.equal(reflectRes.status, 'succeeded');
    assert.equal(searchCalls.length, 1);
    assert.match(capturedPrompts[0], /Already recorded in dsh-memory/);
    assert.match(capturedPrompts[0], /curl with \? needs single quotes/);

    const leadId = reflectRes.lessons[0].id;
    // Guard denial propagates cleanly without changing status to promoted.
    denyWrites = true;
    const denied = await host.tools[0].execute(
      { action: 'promote_to_memory', lessonId: leadId },
      { agent: { id: 'sess-bridge', session: sess } },
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.decision, 'deny');
    assert.equal(denied.lesson.status, 'candidate');

    // Successful promote writes formatted entry through dshMemory guard and marks promoted.
    denyWrites = false;
    const promoted = await host.tools[0].execute(
      { action: 'promote_to_memory', lessonId: leadId },
      { agent: { id: 'sess-bridge', session: sess } },
    );
    assert.equal(promoted.ok, true);
    assert.equal(promoted.lesson.status, 'promoted');
    assert.match(promoted.memoryPath, /harness-lessons\.md$/);
    assert.match(writeCalls[1].args.content, /^-\s*\[\d{4}-\d{2}-\d{2}\]\s+/);
    const drafts = await host.tools[0].execute({ action: 'export_drafts' }, { agent: { id: 'sess-bridge' } });
    assert.equal(drafts.memoryLeads.length, 0);

    await cleanup();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
