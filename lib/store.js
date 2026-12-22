import crypto from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isSafeScriptName } from './surface.js';
import { asString, id, normalizeKey, now, redactSecrets, slugify, truncate } from './util.js';

const LESSONS_FILE = 'lessons.json';
const RUNS_FILE = 'runs.json';
const CURSORS_FILE = 'cursors.json';
const MAX_RUNS = 200;
const MAX_CURSORS = 500;
const MAX_HISTORY = 50;

async function readJson(file, fallback) {
  try {
    const raw = await readFile(file, 'utf8');
    const value = JSON.parse(raw);
    return value ?? fallback;
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      try {
        await rename(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* preserve best-effort */
      }
    }
    return fallback;
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

function commentPrefixFor(scriptName) {
  if (scriptName.endsWith('.js') || scriptName.endsWith('.mjs')) return '//';
  return '#';
}

function scoreMatch(lesson, domainSlug, queryTokens) {
  let score = 0;
  if (lesson.scope === 'global') score += 2;
  else if (lesson.domain === domainSlug) score += 6;
  else return -1;

  if (queryTokens.length > 0) {
    const hay = `${lesson.cue || ''} ${lesson.title || ''}`.toLowerCase();
    for (const token of queryTokens) {
      if (token.length >= 2 && hay.includes(token)) score += 2;
    }
  }
  if (lesson.verdict === 'helped') score += 2;
  return score;
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.lessons = [];
    this.runs = [];
    this.cursors = {};
    this.loaded = false;
  }

  get libraryDir() {
    return path.join(this.dir, 'library');
  }

  get draftsDir() {
    return path.join(this.dir, 'drafts');
  }

  async load() {
    await mkdir(this.dir, { recursive: true });
    await mkdir(this.libraryDir, { recursive: true });
    await mkdir(this.draftsDir, { recursive: true });
    const [lessons, runs, cursors] = await Promise.all([
      readJson(path.join(this.dir, LESSONS_FILE), []),
      readJson(path.join(this.dir, RUNS_FILE), []),
      readJson(path.join(this.dir, CURSORS_FILE), {}),
    ]);
    this.lessons = Array.isArray(lessons) ? lessons.filter((l) => l && l.id) : [];
    this.runs = Array.isArray(runs) ? runs.filter((r) => r && r.id).slice(-MAX_RUNS) : [];
    this.cursors = cursors && typeof cursors === 'object' && !Array.isArray(cursors) ? cursors : {};
    this.loaded = true;
  }

  async saveLessons() {
    await writeJsonAtomic(path.join(this.dir, LESSONS_FILE), this.lessons);
  }

  async saveRuns() {
    this.runs = this.runs.slice(-MAX_RUNS);
    await writeJsonAtomic(path.join(this.dir, RUNS_FILE), this.runs);
  }

  async saveCursors() {
    const keys = Object.keys(this.cursors);
    if (keys.length > MAX_CURSORS) {
      const sorted = keys.sort((a, b) => (this.cursors[a]?.lastRunAt || 0) - (this.cursors[b]?.lastRunAt || 0));
      for (const key of sorted.slice(0, keys.length - MAX_CURSORS)) delete this.cursors[key];
    }
    await writeJsonAtomic(path.join(this.dir, CURSORS_FILE), this.cursors);
  }

  async saveDomainIndex(domain) {
    const domainSlug = slugify(domain || 'general', 'general');
    const dir = path.join(this.libraryDir, domainSlug);
    await mkdir(dir, { recursive: true });
    const entries = this.lessons
      .filter((l) => (l.domain || 'general') === domainSlug)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const lines = [
      `# Harness Evo Library — ${domainSlug}`,
      '',
      'Entries are scoped to this domain. Read relevant items before adapting; never copy facts blindly across projects.',
      '',
    ];
    if (entries.length === 0) {
      lines.push('_(empty)_');
    } else {
      for (const entry of entries) {
        lines.push(`## \`${entry.id}\` [${entry.kind}] ${entry.title}`);
        lines.push(`- status: \`${entry.status}\` | scope: \`${entry.scope || 'domain'}\` | verdict: \`${entry.verdict || 'pending'}\` | track: \`${entry.track || 'INV'}\``);
        if (entry.cue) lines.push(`- cue: ${truncate(entry.cue, 200)}`);
        if (entry.draftPath) lines.push(`- draft: \`${entry.draftPath}\``);
        if (entry.memoryPath) lines.push(`- promoted to dsh-memory: \`${entry.memoryPath}\``);
        if (entry.rejectReason) lines.push(`- rejected: ${truncate(entry.rejectReason, 160)}`);
        lines.push(`- evidence: ${(entry.evidence || []).length} record(s) | version: v${entry.version || 1}`);
        lines.push('');
      }
    }
    const target = path.join(dir, 'INDEX.md');
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, `${lines.join('\n')}\n`, 'utf8');
    await rename(tmp, target);
    return target;
  }

  async saveScriptDraft(lesson) {
    if (!lesson || lesson.kind !== 'script-draft') return null;
    if (!isSafeScriptName(lesson.scriptName)) {
      throw new Error(`unsafe-script-name:${lesson.scriptName || '(empty)'}`);
    }
    const domainSlug = slugify(lesson.domain || 'general', 'general');
    const targetDir = path.resolve(this.draftsDir, domainSlug, 'scripts');
    const baseDir = path.resolve(this.draftsDir);
    if (!targetDir.startsWith(`${baseDir}${path.sep}`)) {
      throw new Error('script-draft-path-escape');
    }
    await mkdir(targetDir, { recursive: true });
    const targetFile = path.resolve(targetDir, lesson.scriptName);
    if (!targetFile.startsWith(`${targetDir}${path.sep}`)) {
      throw new Error('script-draft-file-escape');
    }
    const prefix = commentPrefixFor(lesson.scriptName);
    const body = [
      `${prefix} DRAFT ONLY — generated by dsh-harness-evo (${lesson.id}). Review before executing.`,
      `${prefix} Cue: ${asString(lesson.cue).replace(/\r?\n/g, ' ')}`,
      '',
      redactSecrets(lesson.content),
      '',
    ].join('\n');
    await writeFile(targetFile, body, 'utf8');
    lesson.draftPath = targetFile;
    return targetFile;
  }

  byId(lessonId) {
    return this.lessons.find((l) => l.id === lessonId);
  }

  findDuplicate(kind, title, domain) {
    const key = normalizeKey(title);
    if (!key) return undefined;
    const domainSlug = slugify(domain || 'general', 'general');
    return this.lessons.find(
      (l) =>
        l.kind === kind &&
        (l.domain || 'general') === domainSlug &&
        l.status !== 'rejected' &&
        normalizeKey(l.title) === key,
    );
  }

  list({ kind, status, domain, scope, limit = 50 } = {}) {
    let out = this.lessons.slice();
    if (kind) out = out.filter((l) => l.kind === kind);
    if (status) out = out.filter((l) => l.status === status);
    if (domain) {
      const slug = slugify(domain, 'general');
      out = out.filter((l) => (l.domain || 'general') === slug);
    }
    if (scope) out = out.filter((l) => (l.scope || 'domain') === scope);
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return out.slice(0, Math.max(1, Math.min(200, limit)));
  }

  active() {
    return this.lessons.filter((l) => l.status === 'active');
  }

  rejectedForDomain(domain, limit = 15) {
    const domainSlug = slugify(domain || 'general', 'general');
    return this.lessons
      .filter((l) => l.status === 'rejected' && ((l.scope === 'global') || (l.domain || 'general') === domainSlug))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit);
  }

  matchActiveForContext({ domain = 'general', queryText = '', limit = 6 } = {}) {
    const domainSlug = slugify(domain || 'general', 'general');
    const tokens = asString(queryText)
      .toLowerCase()
      .split(/[\s\p{P}\p{S}]+/u)
      .filter((t) => t.length >= 2)
      .slice(0, 40);

    const scored = [];
    for (const lesson of this.active()) {
      if (lesson.kind === 'memory-lead' || lesson.kind === 'script-draft') continue;
      const score = scoreMatch(lesson, domainSlug, tokens);
      if (score < 0) continue;
      scored.push({ lesson, score });
    }
    scored.sort((a, b) => b.score - a.score || (b.lesson.updatedAt || 0) - (a.lesson.updatedAt || 0));
    return scored.slice(0, limit).map((item) => item.lesson);
  }

  addLesson(input) {
    const timestamp = now();
    const domainSlug = slugify(input.domain || 'general', 'general');
    const lesson = {
      id: id('evo'),
      version: 1,
      track: input.track || 'INV',
      kind: input.kind,
      scope: input.scope || (input.track === 'INV' && input.kind === 'skill' ? 'global' : 'domain'),
      domain: domainSlug,
      title: input.title,
      cue: input.cue || '',
      content: redactSecrets(input.content),
      skillName: input.skillName,
      scriptName: input.scriptName,
      memoryLayer: input.memoryLayer,
      memoryFile: input.memoryFile,
      memoryPath: input.memoryPath,
      draftPath: undefined,
      status: input.status || 'candidate',
      verdict: input.verdict || 'pending',
      confidence: input.confidence ?? 0.5,
      rationale: redactSecrets(input.rationale || ''),
      rejectReason: '',
      evidence: (input.evidence || []).map((e) => ({
        ...e,
        excerpt: redactSecrets(e.excerpt || ''),
      })),
      sourceRunId: input.sourceRunId,
      applications: 0,
      prevContent: undefined,
      prevStatus: undefined,
      createdAt: timestamp,
      updatedAt: timestamp,
      history: [{ at: timestamp, action: 'proposed', note: truncate(redactSecrets(input.rationale || ''), 240) }],
    };
    this.lessons.push(lesson);
    return lesson;
  }

  snapshotBeforeChange(lesson, { includeContent = false } = {}) {
    if (!lesson) return;
    lesson.prevStatus = lesson.status;
    if (includeContent) {
      lesson.prevContent = lesson.content;
    }
  }

  touch(lesson, action, note = '') {
    lesson.updatedAt = now();
    lesson.history = Array.isArray(lesson.history) ? lesson.history : [];
    lesson.history.push({ at: lesson.updatedAt, action, note: truncate(redactSecrets(note), 240) });
    if (lesson.history.length > MAX_HISTORY) {
      lesson.history = lesson.history.slice(-MAX_HISTORY);
    }
  }

  rollback(lesson, note = 'rollback') {
    if (!lesson) return { ok: false, reason: 'missing-lesson' };
    if (lesson.prevContent === undefined && lesson.prevStatus === undefined) {
      return { ok: false, reason: 'no-snapshot-available' };
    }
    const restoredContent = lesson.prevContent !== undefined;
    const restoredStatus = lesson.prevStatus !== undefined;
    const prevContent = lesson.prevContent;
    const prevStatus = lesson.prevStatus;
    if (restoredContent) {
      lesson.content = prevContent;
      lesson.prevContent = undefined;
    }
    if (restoredStatus) {
      lesson.status = prevStatus;
      lesson.prevStatus = undefined;
    }
    lesson.version = Math.max(1, (lesson.version || 1) + 1);
    this.touch(lesson, 'rolled-back', note);
    return { ok: true, restoredContent, restoredStatus };
  }

  addRun(input) {
    const run = {
      id: id('run'),
      startedAt: now(),
      status: 'running',
      ...input,
    };
    this.runs.push(run);
    return run;
  }

  cursor(sessionId) {
    return this.cursors[sessionId] || { lastSeq: 0, lastRunAt: 0, runs: 0 };
  }

  setCursor(sessionId, patch) {
    this.cursors[sessionId] = { ...this.cursor(sessionId), ...patch };
  }
}
