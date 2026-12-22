import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractProbeTask, runProbeCycle } from './probe.js';
import {
  TRACKS,
  buildReflectionPrompt,
  collectStreamText,
  parseReflection,
  reflectorSystemFor,
} from './reflector.js';
import { Store } from './store.js';
import {
  canFitBudget,
  computeActiveChars,
  renderGuidanceSection,
  validateProposalSurface,
} from './surface.js';
import { buildTranscript, detectFriction, isSyntheticUserMessage, isWorthReflecting, stripSystemTags } from './transcript.js';
import {
  clampNumber,
  extractDomainFromCwd,
  now,
  redactSecrets,
  slugify,
  textOfContent,
  truncate,
} from './util.js';

export const SECTION_NAME = 'harness-evo-guidance';
export const SECTION_ORDER = 9600;
const MAX_TRACKED_SESSIONS = 200;

export const DEFAULT_CONFIG = {
  enabled: true,
  dataDir: '',
  autoMode: 'friction', // 'friction' | 'always' | 'off'
  cardSummonStatePath: '',
  memoryBridge: {
    searchBeforeReflect: true,
    autoPromoteMemoryLeads: false,
    defaultGlobalFile: 'harness-lessons.md',
    maxSearchHits: 6,
  },
  friction: {
    minToolErrors: 2,
    minRepeatedToolErrors: 2,
    minSteps: 10,
    minUserCorrections: 1,
  },
  reflection: {
    enabled: true,
    tracks: ['INV', 'DOM'],
    minEvents: 6,
    cooldownMs: 180000,
    maxTranscriptChars: 24000,
    maxProposalsPerTrack: 1,
    maxProposalsTotal: 3,
    provider: '',
    model: '',
    maxTokens: 2048,
    temperature: null,
    timeoutMs: 120000,
  },
  probe: {
    enabled: true,
    maxCandidates: 2,
    maxOutputChars: 4000,
    maxTokens: 2048,
    timeoutMs: 120000,
  },
  injection: {
    enabled: true,
    freezePerSession: true,
    maxLessons: 4,
    maxActiveChars: 1500,
    maxLessonChars: 360,
    includePending: true,
  },
  autoApply: {
    prompt: false,
    skills: false,
    minConfidence: 0.7,
  },
};

export function defaultDataDir(env = process.env) {
  if (env.DSH_PROFILE_DIR) return path.join(env.DSH_PROFILE_DIR, 'harness-evo');
  return path.join(os.homedir(), '.dsh-harness-evo');
}

export function defaultCardSummonStatePath(env = process.env) {
  if (env.DSH_CARD_SUMMON_STATE) return env.DSH_CARD_SUMMON_STATE;
  return path.join(os.homedir(), '.dsh', 'card-summon', 'summons.json');
}

export function normalizeConfig(config = {}) {
  const friction = { ...DEFAULT_CONFIG.friction, ...(config.friction || {}) };
  const reflection = { ...DEFAULT_CONFIG.reflection, ...(config.reflection || {}) };
  const probe = { ...DEFAULT_CONFIG.probe, ...(config.probe || {}) };
  const injection = { ...DEFAULT_CONFIG.injection, ...(config.injection || {}) };
  const autoApply = { ...DEFAULT_CONFIG.autoApply, ...(config.autoApply || {}) };
  const memoryBridge = { ...DEFAULT_CONFIG.memoryBridge, ...(config.memoryBridge || {}) };

  const rawAutoMode = String(config.autoMode ?? DEFAULT_CONFIG.autoMode).toLowerCase();
  const autoMode = ['friction', 'always', 'off'].includes(rawAutoMode) ? rawAutoMode : 'friction';

  friction.minToolErrors = clampNumber(friction.minToolErrors, 1, 50, 2);
  friction.minRepeatedToolErrors = clampNumber(friction.minRepeatedToolErrors, 1, 50, 2);
  friction.minSteps = clampNumber(friction.minSteps, 1, 200, 10);
  friction.minUserCorrections = clampNumber(friction.minUserCorrections, 1, 50, 1);

  const rawTracks = Array.isArray(reflection.tracks) ? reflection.tracks : DEFAULT_CONFIG.reflection.tracks;
  const tracks = rawTracks.map((t) => String(t).toUpperCase()).filter((t) => TRACKS.includes(t));
  reflection.tracks = tracks.length > 0 ? [...new Set(tracks)] : ['INV'];
  reflection.minEvents = clampNumber(reflection.minEvents, 1, 1000, 6);
  reflection.cooldownMs = clampNumber(reflection.cooldownMs, 0, 3600000, 180000);
  reflection.maxTranscriptChars = clampNumber(reflection.maxTranscriptChars, 2000, 200000, 24000);
  reflection.maxProposalsPerTrack = clampNumber(reflection.maxProposalsPerTrack, 1, 5, 1);
  reflection.maxProposalsTotal = clampNumber(reflection.maxProposalsTotal, 1, 10, 3);
  reflection.maxTokens = clampNumber(reflection.maxTokens, 256, 8192, 2048);
  reflection.timeoutMs = clampNumber(reflection.timeoutMs, 1000, 600000, 120000);
  if (reflection.temperature !== null && reflection.temperature !== undefined && reflection.temperature !== '') {
    reflection.temperature = clampNumber(reflection.temperature, 0, 2, null);
  } else {
    reflection.temperature = null;
  }

  probe.maxCandidates = clampNumber(probe.maxCandidates, 1, 5, 2);
  probe.maxOutputChars = clampNumber(probe.maxOutputChars, 500, 12000, 4000);
  probe.maxTokens = clampNumber(probe.maxTokens, 256, 8192, 2048);
  probe.timeoutMs = clampNumber(probe.timeoutMs, 1000, 600000, 120000);

  injection.maxLessons = clampNumber(injection.maxLessons, 1, 12, 4);
  injection.maxActiveChars = clampNumber(injection.maxActiveChars, 400, 6000, 1500);
  injection.maxLessonChars = clampNumber(injection.maxLessonChars, 100, 1200, 360);
  injection.freezePerSession = injection.freezePerSession !== false;
  injection.includePending = injection.includePending !== false;

  autoApply.prompt = autoApply.prompt === true;
  autoApply.skills = autoApply.skills === true;
  autoApply.minConfidence = clampNumber(autoApply.minConfidence, 0, 1, 0.7);

  memoryBridge.searchBeforeReflect = memoryBridge.searchBeforeReflect !== false;
  memoryBridge.autoPromoteMemoryLeads = memoryBridge.autoPromoteMemoryLeads === true;
  memoryBridge.maxSearchHits = clampNumber(memoryBridge.maxSearchHits, 1, 15, 6);
  const rawDefaultFile = String(memoryBridge.defaultGlobalFile || DEFAULT_CONFIG.memoryBridge.defaultGlobalFile).trim();
  memoryBridge.defaultGlobalFile =
    /^[A-Za-z0-9._\u4e00-\u9fff-]+\.md$/i.test(rawDefaultFile) && !rawDefaultFile.includes('..')
      ? rawDefaultFile
      : DEFAULT_CONFIG.memoryBridge.defaultGlobalFile;

  return {
    ...DEFAULT_CONFIG,
    ...config,
    enabled: config.enabled !== false,
    autoMode,
    dataDir: config.dataDir || defaultDataDir(),
    cardSummonStatePath: config.cardSummonStatePath || defaultCardSummonStatePath(),
    friction,
    reflection,
    probe,
    injection,
    autoApply,
    memoryBridge,
  };
}

export class HarnessEvo {
  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.config = normalizeConfig(config);
    this.store = new Store(this.config.dataDir);
    this.disposed = false;
    this.skillsService = null;
    this.memoryService = null;
    this.skillDisposers = new Map();
    this.sessions = new Map(); // sessionId -> session (multi-session safe)
    this.sessionState = new Map(); // sessionId -> { pending, queued, running, again, lastTrigger }
    this.frozenPrompts = new Map(); // sessionId -> { text, frozenAt, domain }
    this.summonCache = { mtime: -1, map: {} };
    this.queue = Promise.resolve();
    this.lastError = undefined;
    this.ready = this.store
      .load()
      .then(() => this.restoreSkills())
      .catch((error) => {
        this.lastError = String(error && error.message ? error.message : error);
        this.log('warn', `failed to load store: ${this.lastError}`);
      });
  }

  log(level, message) {
    try {
      const logger = this.ctx?.logger;
      if (logger && typeof logger[level] === 'function') {
        logger[level](`[harness-evo] ${message}`);
      }
    } catch {
      /* logging must never interrupt the host */
    }
  }

  setSkillsService(service) {
    if (this.skillsService === service) return;
    for (const lessonId of [...this.skillDisposers.keys()]) this.disposeSkill(lessonId);
    this.skillsService = service || null;
    if (this.skillsService && this.store.loaded && !this.disposed) {
      this.restoreSkills();
    }
  }

  setMemoryService(service) {
    this.memoryService = service || null;
  }

  cwdOfSession(session, assembleContext = {}) {
    return (
      assembleContext?.variables?.cwd ||
      assembleContext?.cwd ||
      session?.requestContext?.()?.cwd ||
      session?.requestHeader?.()?.config?.cwd ||
      session?.header?.cwd ||
      ''
    );
  }

  todayIsoDate() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  formatMemoryEntry(lesson) {
    const raw = redactSecrets(String(lesson?.content ?? '')).replace(/\r\n/g, '\n').trim();
    if (/^-\s*\[\d{4}-\d{2}-\d{2}\]\s+/.test(raw)) return raw;
    const singleLine = raw.replace(/\s*\n+\s*/g, '；').replace(/\s{2,}/g, ' ').trim();
    const title = redactSecrets(String(lesson?.title ?? '')).trim();
    const cue = lesson?.cue ? `（触发：${redactSecrets(String(lesson.cue)).replace(/\s*\n+\s*/g, ' ').trim()}）` : '';
    const body = title ? `**${title}**${cue}：${singleLine}` : `${cue}${singleLine}`;
    return `- [${this.todayIsoDate()}] ${truncate(body, 900)}`;
  }

  searchExistingMemory(query, cwd) {
    if (!this.memoryService || typeof this.memoryService.search !== 'function') return [];
    if (!this.config.memoryBridge.searchBeforeReflect) return [];
    const clean = String(query ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (clean.length < 2) return [];
    try {
      const res = this.memoryService.search(clean, {
        scope: 'current',
        cwd: cwd || '',
        limit: this.config.memoryBridge.maxSearchHits,
      });
      if (!res || res.ok === false || !Array.isArray(res.results)) return [];
      return res.results.slice(0, this.config.memoryBridge.maxSearchHits);
    } catch {
      return [];
    }
  }

  rememberSession(session) {
    if (!session || !session.id) return;
    if (this.sessions.has(session.id)) this.sessions.delete(session.id);
    this.sessions.set(session.id, session);
    while (this.sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      this.sessions.delete(oldest);
      this.sessionState.delete(oldest);
      this.frozenPrompts.delete(oldest);
    }
  }

  sessionFor(sessionId) {
    return sessionId ? this.sessions.get(sessionId) : undefined;
  }

  stateFor(sessionId) {
    let state = this.sessionState.get(sessionId);
    if (!state) {
      state = { pending: new Set(), queued: false, running: false, again: false, lastTrigger: '' };
      this.sessionState.set(sessionId, state);
    }
    return state;
  }

  sessionIdOf(holder) {
    return holder?.sessionId || holder?.session?.header?.id || holder?.session?.id || holder?.id || '';
  }

  isCardSummoned(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return false;
    if (this.memoryService && typeof this.memoryService.isSummoned === 'function') {
      try {
        return Boolean(this.memoryService.isSummoned(sessionId));
      } catch {
        /* fall back to direct file check */
      }
    }
    const statePath = this.config.cardSummonStatePath;
    if (!statePath) return false;
    try {
      const st = statSync(statePath);
      const mtime = st.mtimeMs;
      if (mtime !== this.summonCache.mtime) {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
        const map = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        this.summonCache = { mtime, map };
      }
      const hit = this.summonCache.map[sessionId];
      return Boolean(hit && typeof hit === 'object');
    } catch {
      this.summonCache = { mtime: -1, map: {} };
      return false;
    }
  }

  domainOfSession(session, assembleContext = {}) {
    const cwd =
      assembleContext?.variables?.cwd ||
      assembleContext?.cwd ||
      session?.requestContext?.()?.cwd ||
      session?.requestHeader?.()?.config?.cwd ||
      session?.header?.cwd ||
      '';
    return extractDomainFromCwd(cwd);
  }

  handleEvent(session, event) {
    if (this.disposed || !session || !event) return;
    this.rememberSession(session);
    if (event.type !== 'turn/end') return;
    if (this.config.autoMode === 'off') return;
    this.schedule(session, this.config.autoMode === 'always' ? 'turn-end' : 'friction');
  }

  schedule(session, trigger = 'friction') {
    if (this.disposed || !this.config.enabled || !this.config.reflection.enabled) return;
    if (!session || session.header?.origin === 'side') return;
    if (this.isCardSummoned(session.id)) return;

    const state = this.stateFor(session.id);
    state.lastTrigger = trigger;
    if (state.queued || state.running) {
      state.again = true;
      return;
    }
    const cursor = this.store.cursor(session.id);
    if (now() - (cursor.lastRunAt || 0) < this.config.reflection.cooldownMs) return;

    state.queued = true;
    this.queue = this.queue
      .then(async () => {
        if (this.disposed) return;
        state.running = true;
        try {
          await this.run(session, trigger);
        } catch (error) {
          this.lastError = String(error && error.message ? error.message : error);
          this.log('warn', `reflection failed: ${this.lastError}`);
        } finally {
          state.running = false;
          state.queued = false;
          if (state.again && !this.disposed) {
            state.again = false;
            this.schedule(session, trigger);
          }
        }
      })
      .catch(() => undefined);
  }

  selectModel(session) {
    const { provider, model } = this.config.reflection;
    if (provider && model) return { provider, model, source: 'config' };
    const reqCtx = session?.requestContext?.();
    if (reqCtx?.provider && reqCtx?.model) {
      return { provider: reqCtx.provider, model: reqCtx.model, source: 'session' };
    }
    const header = session?.requestHeader?.();
    if (header?.config?.provider && header?.config?.model) {
      return { provider: header.config.provider, model: header.config.model, source: 'session-header' };
    }
    const defaults = this.ctx?.get?.('agentDefaultModel');
    const selection = defaults?.currentSelection?.();
    if (selection?.provider && selection?.model) {
      return { provider: selection.provider, model: selection.model, source: 'profile-default' };
    }
    return { provider: '', model: '', source: 'none' };
  }

  async run(session, trigger = 'manual', { force = false, domain: explicitDomain = '' } = {}) {
    await this.ready;
    if (this.disposed) return { status: 'skipped', reason: 'disposed' };
    if (!session) return { status: 'failed', reason: 'missing-session' };
    if (this.isCardSummoned(session.id) && !force) {
      return { status: 'skipped', reason: 'card-summon-active' };
    }

    const cursor = this.store.cursor(session.id);
    const all = session.snapshotEvents?.() || [];
    const events = all.filter((e) => e && typeof e.seq === 'number' && e.seq > (cursor.lastSeq || 0));
    const { stats, text } = buildTranscript(events, {
      maxChars: this.config.reflection.maxTranscriptChars,
    });

    if (!force && !isWorthReflecting(stats, { minEvents: this.config.reflection.minEvents })) {
      this.store.setCursor(session.id, { lastSeq: session.seq || cursor.lastSeq });
      await this.store.saveCursors();
      return { status: 'skipped', reason: 'not-enough-substance', stats };
    }

    const friction = detectFriction(stats, this.config.friction);
    if (!force && trigger === 'friction' && !friction.triggered) {
      this.store.setCursor(session.id, { lastSeq: session.seq || cursor.lastSeq });
      await this.store.saveCursors();
      return { status: 'skipped', reason: 'no-friction-signal', stats };
    }

    const domain = explicitDomain ? slugify(explicitDomain, 'general') : this.domainOfSession(session);
    const selection = this.selectModel(session);
    const run = this.store.addRun({
      sessionId: session.id,
      domain,
      trigger,
      frictionReasons: friction.reasons,
      tracks: [...this.config.reflection.tracks],
      provider: selection.provider,
      model: selection.model,
      modelSource: selection.source,
      fromSeq: cursor.lastSeq || 0,
      toSeq: session.seq || 0,
      stats,
    });
    await this.store.saveRuns();

    if (!selection.provider || !selection.model) {
      run.status = 'failed';
      run.error = 'no-model-route';
      run.finishedAt = now();
      await this.store.saveRuns();
      return { status: 'failed', reason: 'no-model-route', runId: run.id };
    }

    const existingLessons = this.store.list({ domain, limit: 20 });
    const rejectedLessons = this.store.rejectedForDomain(domain, 15);
    const cwd = this.cwdOfSession(session);
    const recentTaskQuery = extractProbeTask(events, { maxChars: 120 });
    const memoryHits = this.searchExistingMemory(recentTaskQuery, cwd);
    const prompt = buildReflectionPrompt({
      transcript: text,
      stats,
      domain,
      existingLessons,
      rejectedLessons,
      memoryHits,
      maxProposals: this.config.reflection.maxProposalsPerTrack,
    });

    const collectedProposals = [];
    const collectedRejected = [];
    const trackSummaries = [];
    const trackErrors = [];

    for (const track of this.config.reflection.tracks) {
      if (collectedProposals.length >= this.config.reflection.maxProposalsTotal) break;
      try {
        const stream = this.ctx.llm.stream({
          provider: selection.provider,
          model: selection.model,
          system: reflectorSystemFor(track),
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          maxTokens: this.config.reflection.maxTokens,
          ...(this.config.reflection.temperature === null
            ? {}
            : { temperature: this.config.reflection.temperature }),
          sessionId: session.id,
          purpose: `harness-evo-reflect-${track.toLowerCase()}`,
          signal: AbortSignal.timeout(this.config.reflection.timeoutMs),
        });
        const collected = await collectStreamText(stream);
        if (collected.finish && collected.finish.kind && collected.finish.kind !== 'stop') {
          trackErrors.push(`${track}:finish:${collected.finish.kind}`);
          continue;
        }
        const parsed = parseReflection(collected.text, {
          track,
          domain,
          maxProposals: Math.min(
            this.config.reflection.maxProposalsPerTrack,
            this.config.reflection.maxProposalsTotal - collectedProposals.length,
          ),
        });
        if (parsed.summary) trackSummaries.push(`[${track}] ${parsed.summary}`);
        if (!parsed.ok) {
          trackErrors.push(`${track}:${parsed.error}`);
          collectedRejected.push(...(parsed.rejected || []));
          continue;
        }
        collectedProposals.push(...parsed.proposals);
        collectedRejected.push(...(parsed.rejected || []));
      } catch (error) {
        trackErrors.push(`${track}:${String(error && error.message ? error.message : error)}`);
      }
    }

    run.summary = trackSummaries.join(' | ');
    run.trackErrors = trackErrors;
    run.rejected = collectedRejected;

    if (collectedProposals.length === 0 && trackErrors.length === this.config.reflection.tracks.length) {
      run.status = 'failed';
      run.error = trackErrors.join('; ');
      run.finishedAt = now();
      await this.store.saveRuns();
      return { status: 'failed', reason: run.error, runId: run.id };
    }

    let probeResult;
    if (this.config.probe.enabled && collectedProposals.some((p) => p.kind !== 'memory-lead' && p.kind !== 'script-draft')) {
      const task = extractProbeTask(events, { proposals: collectedProposals });
      if (!task) {
        probeResult = { status: 'skipped', reason: 'no-substantive-task', decisions: [] };
      } else {
        try {
          probeResult = await runProbeCycle({
            task,
            proposals: collectedProposals,
            provider: selection.provider,
            model: selection.model,
            sessionId: session.id,
            stream: (options) => this.ctx.llm.stream(options),
            maxCandidates: this.config.probe.maxCandidates,
            maxOutputChars: this.config.probe.maxOutputChars,
            maxTokens: this.config.probe.maxTokens,
            timeoutMs: this.config.probe.timeoutMs,
            temperature: this.config.reflection.temperature,
          });
          run.probe = {
            status: probeResult.status,
            task: truncate(task, 600),
            idMap: probeResult.idMap,
            blindChoice: probeResult.blindChoice,
            blindWhy: probeResult.blindWhy,
            winnerKey: probeResult.winnerKey,
            decisions: probeResult.decisions,
            summary: probeResult.summary || '',
          };
        } catch (error) {
          probeResult = {
            status: 'failed',
            reason: String(error && error.message ? error.message : error),
            decisions: [],
          };
          run.probe = { status: 'failed', reason: probeResult.reason };
        }
      }
    } else {
      probeResult = {
        status: 'skipped',
        reason: this.config.probe.enabled ? 'no-probeable-proposals' : 'disabled',
        decisions: [],
      };
      run.probe = probeResult;
    }

    const decisionByTitle = new Map(
      (probeResult.decisions || []).map((decision) => [decision.title, decision]),
    );
    const cleanUserMessages = [...events]
      .reverse()
      .filter((e) => e.type === 'user/message')
      .map((e) => textOfContent(e?.data?.content ?? e?.data?.message?.content))
      .filter((raw) => !isSyntheticUserMessage(raw))
      .map((raw) => stripSystemTags(raw))
      .filter(Boolean);
    const excerpt = truncate(redactSecrets(cleanUserMessages[0] || ''), 280);

    const state = this.stateFor(session.id);
    const touched = [];
    for (const proposal of collectedProposals) {
      const decision = decisionByTitle.get(proposal.title);
      if (decision?.content) {
        const recheck = validateProposalSurface({ ...proposal, content: decision.content });
        if (recheck.ok) proposal.content = decision.content;
      }

      const evidence = [{ sessionId: session.id, seq: session.seq || 0, trigger, excerpt, at: now() }];
      let lesson = this.store.findDuplicate(proposal.kind, proposal.title, domain);
      if (lesson) {
        this.store.snapshotBeforeChange(lesson, { includeContent: true });
        const prevConf = lesson.confidence || 0;
        lesson.evidence = [...(lesson.evidence || []), ...evidence].slice(-10);
        lesson.confidence = Math.min(0.95, Math.max(prevConf, proposal.confidence) + 0.05);
        if (decision?.content || proposal.confidence >= prevConf) {
          lesson.content = proposal.content;
          lesson.version = (lesson.version || 1) + 1;
        }
        this.store.touch(lesson, 'reinforced', proposal.rationale);
      } else {
        lesson = this.store.addLesson({ ...proposal, evidence, sourceRunId: run.id });
      }

      if (proposal.kind === 'script-draft') {
        try {
          await this.store.saveScriptDraft(lesson);
          this.store.touch(lesson, 'draft-written', lesson.draftPath || '');
        } catch (error) {
          this.store.touch(lesson, 'draft-error', String(error && error.message ? error.message : error));
        }
      }

      if (decision) {
        lesson.verdict = decision.verdict;
        lesson.probe = {
          runId: run.id,
          idMap: probeResult.idMap,
          blindChoice: probeResult.blindChoice,
          winnerKey: probeResult.winnerKey,
          verdict: decision.verdict,
          adopt: decision.adopt,
          confidence: decision.confidence,
          reason: decision.reason,
        };
        this.store.touch(lesson, 'attributed', `${decision.verdict} (adopt=${decision.adopt}): ${decision.reason}`);
      } else if (proposal.kind !== 'memory-lead' && proposal.kind !== 'script-draft') {
        lesson.verdict = 'pending';
        this.store.touch(lesson, 'probe-pending', probeResult.reason || probeResult.status);
      }

      if (lesson.status === 'candidate' && proposal.kind === 'memory-lead' && this.config.memoryBridge.autoPromoteMemoryLeads) {
        if (this.memoryService && !this.isCardSummoned(session.id) && (lesson.confidence || 0) >= this.config.autoApply.minConfidence) {
          const promoted = await this.promoteToMemory(lesson, {
            agent: { id: session.id, session, cwd },
            reason: 'auto-promote',
          });
          if (!promoted.ok) state.pending.add(lesson.id);
        }
      } else if (lesson.status === 'candidate' && proposal.kind !== 'memory-lead' && proposal.kind !== 'script-draft') {
        const allowAuto = proposal.kind === 'skill' ? this.config.autoApply.skills : this.config.autoApply.prompt;
        const probePassed =
          this.config.probe.enabled &&
          probeResult.status === 'succeeded' &&
          decision?.adopt === true &&
          decision?.verdict === 'helped' &&
          probeResult.winnerKey !== 'base';
        const effectiveConf = decision
          ? Math.min(lesson.confidence || 0, decision.confidence || 0)
          : lesson.confidence || 0;
        if (allowAuto && probePassed && effectiveConf >= this.config.autoApply.minConfidence) {
          const act = this.activate(lesson, 'auto', { sessionId: session.id, preserveFrozen: true });
          if (!act.ok) state.pending.add(lesson.id);
        } else {
          state.pending.add(lesson.id);
        }
      }

      touched.push({
        id: lesson.id,
        track: lesson.track,
        kind: lesson.kind,
        domain: lesson.domain,
        title: lesson.title,
        status: lesson.status,
        verdict: lesson.verdict,
        draftPath: lesson.draftPath,
      });
    }

    run.lessons = touched;
    run.status = 'succeeded';
    run.finishedAt = now();
    this.store.setCursor(session.id, {
      lastSeq: session.seq || cursor.lastSeq,
      lastRunAt: now(),
      runs: (cursor.runs || 0) + 1,
    });
    await Promise.all([
      this.store.saveLessons(),
      this.store.saveRuns(),
      this.store.saveCursors(),
      this.store.saveDomainIndex(domain),
    ]);

    this.log('info', `reflection ${run.id} (${domain}): ${touched.length} lesson(s)`);
    return {
      status: 'succeeded',
      runId: run.id,
      domain,
      summary: run.summary,
      friction,
      lessons: touched,
      rejected: collectedRejected,
      probe: {
        status: probeResult.status,
        reason: probeResult.reason,
        blindChoice: probeResult.blindChoice,
        winnerKey: probeResult.winnerKey,
        idMap: probeResult.idMap,
        decisions: probeResult.decisions || [],
      },
    };
  }

  activate(lesson, reason = 'manual', { sessionId = '', preserveFrozen = false } = {}) {
    if (!lesson) return { ok: false, error: 'missing-lesson' };
    if (lesson.kind === 'memory-lead') {
      return { ok: false, error: 'memory-lead-must-use-memory-write' };
    }
    if (lesson.kind === 'script-draft') {
      return { ok: false, error: 'script-draft-review-only' };
    }
    if (lesson.status === 'active') return { ok: true, alreadyActive: true };

    const domainActive = this.store.matchActiveForContext({
      domain: lesson.domain || 'general',
      limit: 50,
    });
    const budget = canFitBudget(domainActive, lesson, {
      maxActiveChars: this.config.injection.maxActiveChars,
      maxLessonChars: this.config.injection.maxLessonChars,
    });
    if (!budget.fits) {
      return {
        ok: false,
        error: 'active-budget-exceeded',
        used: budget.used,
        add: budget.add,
        limit: budget.limit,
      };
    }

    this.store.snapshotBeforeChange(lesson, { includeContent: false });
    lesson.status = 'active';
    lesson.applications = (lesson.applications || 0) + 1;
    this.store.touch(lesson, 'activated', reason);
    if (lesson.kind === 'skill') this.registerSkill(lesson);
    if (!preserveFrozen && sessionId) this.refreshSessionPrompt(sessionId);
    return { ok: true };
  }

  deactivate(lesson, reason = 'manual', { sessionId = '' } = {}) {
    if (!lesson) return { ok: false, error: 'missing-lesson' };
    this.store.snapshotBeforeChange(lesson, { includeContent: false });
    lesson.status = 'candidate';
    this.store.touch(lesson, 'deactivated', reason);
    this.disposeSkill(lesson.id);
    if (sessionId) this.refreshSessionPrompt(sessionId);
    return { ok: true };
  }

  reject(lesson, reason = 'manual', { sessionId = '' } = {}) {
    if (!lesson) return { ok: false, error: 'missing-lesson' };
    this.store.snapshotBeforeChange(lesson, { includeContent: false });
    lesson.status = 'rejected';
    lesson.rejectReason = redactSecrets(truncate(reason, 240));
    this.store.touch(lesson, 'rejected', reason);
    this.disposeSkill(lesson.id);
    if (sessionId) this.refreshSessionPrompt(sessionId);
    return { ok: true };
  }

  rollback(lesson, reason = 'manual', { sessionId = '' } = {}) {
    const res = this.store.rollback(lesson, reason);
    if (!res.ok) return res;
    if (lesson.kind === 'skill') {
      if (lesson.status === 'active') this.registerSkill(lesson);
      else this.disposeSkill(lesson.id);
    }
    if (sessionId) this.refreshSessionPrompt(sessionId);
    return res;
  }

  async promoteToMemory(lesson, { agent = undefined, layer = '', file = '', header = '', content = '', reason = 'promote' } = {}) {
    if (!lesson) return { ok: false, error: 'missing-lesson' };
    if (!this.memoryService || typeof this.memoryService.write !== 'function') {
      return { ok: false, error: 'dsh-memory-service-unavailable' };
    }
    const targetLayer = ['global', 'project'].includes(layer)
      ? layer
      : (['global', 'project'].includes(lesson.memoryLayer) ? lesson.memoryLayer : 'global');
    const rawFile = file || lesson.memoryFile || (targetLayer === 'global' ? this.config.memoryBridge.defaultGlobalFile : '');
    const entryText = content ? String(content).trim() : this.formatMemoryEntry(lesson);
    const defaultHeader =
      targetLayer === 'global' && rawFile === this.config.memoryBridge.defaultGlobalFile
        ? '<!-- Harness 复盘经验 · 通用坑、工具避坑、工作流规则（由 dsh-harness-evo 经 dsh-memory 守卫写入） -->'
        : (header || `<!-- ${truncate(lesson.title, 40)} · ${lesson.domain || 'general'} ${lesson.kind || 'note'} -->`);

    const writeArgs = {
      action: 'append',
      layer: targetLayer,
      ...(rawFile ? { file: rawFile } : {}),
      header: header || defaultHeader,
      content: entryText,
    };
    const res = await this.memoryService.write(writeArgs, { agent });
    if (!res || res.ok !== true) {
      return {
        ok: false,
        error: res?.error || 'dsh-memory-write-failed',
        decision: res?.decision,
      };
    }

    const sessionId = this.sessionIdOf(agent);
    this.store.snapshotBeforeChange(lesson, { includeContent: false });
    lesson.status = 'promoted';
    lesson.memoryLayer = targetLayer;
    if (rawFile) lesson.memoryFile = rawFile;
    if (res.path) lesson.memoryPath = res.path;
    this.disposeSkill(lesson.id);
    if (sessionId) {
      this.stateFor(sessionId).pending.delete(lesson.id);
      this.refreshSessionPrompt(sessionId);
    }
    this.store.touch(lesson, 'promoted', `${reason} -> ${res.path || `${targetLayer}/${rawFile}`}`);
    return {
      ok: true,
      layer: targetLayer,
      file: rawFile || undefined,
      memoryPath: res.path || undefined,
      entry: entryText,
    };
  }

  refreshSessionPrompt(sessionId) {
    if (!sessionId) {
      this.frozenPrompts.clear();
      return;
    }
    this.frozenPrompts.delete(sessionId);
  }

  registerSkill(lesson) {
    if (!lesson?.skillName || this.skillDisposers.has(lesson.id)) return;
    if (!this.skillsService || typeof this.skillsService.register !== 'function') return;
    try {
      const dispose = this.skillsService.register({
        name: lesson.skillName,
        description: truncate(lesson.title, 200),
        whenToUse: truncate(lesson.cue || lesson.rationale || lesson.title, 400),
        content: lesson.content,
        source: 'runtime',
        provider: 'dsh-harness-evo',
        invocation: { modelInvocable: true, userInvocable: true },
        metadata: { lessonId: lesson.id, domain: lesson.domain, track: lesson.track },
      });
      if (typeof dispose === 'function') this.skillDisposers.set(lesson.id, dispose);
    } catch (error) {
      this.log('warn', `skill registration failed for ${lesson.skillName}: ${error?.message || error}`);
    }
  }

  disposeSkill(lessonId) {
    const dispose = this.skillDisposers.get(lessonId);
    if (!dispose) return;
    this.skillDisposers.delete(lessonId);
    try {
      dispose();
    } catch {
      /* ignore */
    }
  }

  restoreSkills() {
    if (!this.skillsService) return;
    for (const lesson of this.store.active()) {
      if (lesson.kind === 'skill') this.registerSkill(lesson);
    }
  }

  promptText(assembleContext = {}) {
    if (!this.config.enabled || !this.config.injection.enabled || !this.store.loaded) return '';
    const sessionId = this.sessionIdOf(assembleContext);
    if (sessionId && this.isCardSummoned(sessionId)) return '';

    if (this.config.injection.freezePerSession && sessionId && this.frozenPrompts.has(sessionId)) {
      return this.frozenPrompts.get(sessionId).text;
    }

    const session = sessionId ? this.sessionFor(sessionId) : assembleContext.session;
    const domain = this.domainOfSession(session, assembleContext);
    const matched = this.store.matchActiveForContext({
      domain,
      limit: this.config.injection.maxLessons,
    });
    const activeText = matched.filter((l) => l.kind !== 'skill');
    const skillTriggers = matched.filter((l) => l.kind === 'skill');

    const pendingIds = sessionId ? [...this.stateFor(sessionId).pending] : [];
    const pending = pendingIds
      .map((lessonId) => this.store.byId(lessonId))
      .filter((l) => l && l.status === 'candidate');

    const text = renderGuidanceSection({
      active: activeText,
      skillTriggers,
      pending,
      maxActiveChars: this.config.injection.maxActiveChars,
      maxLessonChars: this.config.injection.maxLessonChars,
      includePending: this.config.injection.includePending,
    });

    if (this.config.injection.freezePerSession && sessionId) {
      this.frozenPrompts.set(sessionId, { text, frozenAt: now(), domain });
    }
    return text;
  }

  exportDrafts(domain = '') {
    const filterSlug = domain ? slugify(domain, 'general') : '';
    const matches = (l) => !filterSlug || (l.domain || 'general') === filterSlug;
    return {
      scriptDrafts: this.store.lessons
        .filter((l) => l.kind === 'script-draft' && matches(l))
        .map((l) => ({
          id: l.id,
          domain: l.domain,
          title: l.title,
          scriptName: l.scriptName,
          draftPath: l.draftPath,
          cue: l.cue,
        })),
      memoryLeads: this.store.lessons
        .filter((l) => l.kind === 'memory-lead' && l.status !== 'rejected' && l.status !== 'promoted' && matches(l))
        .map((l) => ({
          id: l.id,
          domain: l.domain,
          title: l.title,
          cue: l.cue,
          memoryLayer: l.memoryLayer || 'global',
          memoryFile: l.memoryFile || this.config.memoryBridge.defaultGlobalFile,
          content: truncate(l.content, 400),
          hint: 'Use harness_evo action=promote_to_memory (or dsh-memory memory_write).',
        })),
    };
  }

  status(sessionId = '') {
    const lessons = this.store.lessons;
    const active = lessons.filter((l) => l.status === 'active');
    return {
      enabled: this.config.enabled,
      autoMode: this.config.autoMode,
      sectionOrder: SECTION_ORDER,
      interpolate: false,
      freezePerSession: this.config.injection.freezePerSession,
      frozenSessions: this.frozenPrompts.size,
      sessionFrozen: sessionId ? this.frozenPrompts.has(sessionId) : false,
      cardSummoned: sessionId ? this.isCardSummoned(sessionId) : false,
      memoryBridge: {
        connected: Boolean(this.memoryService),
        version: this.memoryService?.version || null,
        searchBeforeReflect: this.config.memoryBridge.searchBeforeReflect,
        autoPromoteMemoryLeads: this.config.memoryBridge.autoPromoteMemoryLeads,
        defaultGlobalFile: this.config.memoryBridge.defaultGlobalFile,
      },
      dataDir: this.config.dataDir,
      loaded: this.store.loaded,
      tracks: this.config.reflection.tracks,
      autoApply: this.config.autoApply,
      budget: {
        activeChars: computeActiveChars(active, this.config.injection.maxLessonChars),
        maxActiveChars: this.config.injection.maxActiveChars,
      },
      lastError: this.lastError,
      counts: {
        total: lessons.length,
        active: active.length,
        candidate: lessons.filter((l) => l.status === 'candidate').length,
        promoted: lessons.filter((l) => l.status === 'promoted').length,
        rejected: lessons.filter((l) => l.status === 'rejected').length,
        scriptDrafts: lessons.filter((l) => l.kind === 'script-draft').length,
        memoryLeads: lessons.filter((l) => l.kind === 'memory-lead').length,
        skillsRegistered: this.skillDisposers.size,
        trackedSessions: this.sessions.size,
        runs: this.store.runs.length,
      },
      pendingForSession: sessionId ? [...this.stateFor(sessionId).pending] : [],
      recentRuns: this.store.runs.slice(-5).map((r) => ({
        id: r.id,
        sessionId: r.sessionId,
        domain: r.domain,
        status: r.status,
        trigger: r.trigger,
        model: r.model,
        error: r.error,
        winnerKey: r.probe?.winnerKey,
        lessons: r.lessons?.length || 0,
        startedAt: r.startedAt,
      })),
    };
  }

  async dispose() {
    this.disposed = true;
    for (const lessonId of [...this.skillDisposers.keys()]) this.disposeSkill(lessonId);
    this.sessions.clear();
    this.sessionState.clear();
    this.frozenPrompts.clear();
  }
}
