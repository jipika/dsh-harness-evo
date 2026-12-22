import { asString, hasPotentialSecret, truncate } from './util.js';

export const TEMPLATE_BRACE_RE = /\{\{|\{%|\}\}|%\}/;
export const SKILL_NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const SCRIPT_NAME_RE = /^[a-z0-9][a-z0-9_-]*\.(py|mjs|js|sh)$/;

const GRADER_MARKERS = [
  'grader verdict',
  'rubric_score',
  'rubric score',
  'grading criteria',
  'the grader expects',
  'expected answer:',
  'answer key:',
  'hidden reference answer',
  '评分标准期望',
  '阅卷人期望',
];

const FLUFF_EXACT = new Set([
  'be thorough',
  'be careful',
  'double check',
  'double check your work',
  'think carefully',
  'read carefully',
  'verify everything',
  'pay attention to details',
  'follow instructions',
  '仔细检查',
  '认真思考',
  '注意细节',
  '多检查几遍',
  '认真阅读',
  '遵守指令',
  '务必严谨',
  '确保正确',
  '检查边界条件',
]);

export function hasTemplateBraces(text) {
  return TEMPLATE_BRACE_RE.test(String(text ?? ''));
}

export function findGraderMarker(text) {
  const low = String(text ?? '').toLowerCase();
  return GRADER_MARKERS.find((marker) => low.includes(marker)) || '';
}

export function isGenericFluff(content) {
  const raw = asString(content);
  if (!raw || raw.length < 18) return true;
  const normalized = raw.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();
  if (FLUFF_EXACT.has(normalized)) return true;
  return false;
}

export function isSafeSkillName(name) {
  return SKILL_NAME_RE.test(asString(name).toLowerCase());
}

export function isSafeScriptName(name) {
  const clean = asString(name);
  if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) return false;
  return SCRIPT_NAME_RE.test(clean);
}

/**
 * Validate a candidate or active lesson against surface rules.
 * Returns { ok: boolean, errors: string[] }.
 */
export function validateProposalSurface(proposal) {
  const errors = [];
  if (!proposal || typeof proposal !== 'object') {
    return { ok: false, errors: ['invalid-proposal-object'] };
  }
  const kind = asString(proposal.kind);
  const title = asString(proposal.title);
  const content = asString(proposal.content);
  const cue = asString(proposal.cue);

  if (!title) errors.push('missing-title');
  if (!content) errors.push('missing-content');
  if (!cue || cue.length < 4) errors.push('missing-or-short-cue');

  const combined = `${title}\n${cue}\n${content}\n${asString(proposal.rationale)}`;
  if (kind !== 'script-draft' && hasTemplateBraces(combined)) {
    errors.push('contains-template-braces');
  }
  if (hasPotentialSecret(combined)) {
    errors.push('contains-potential-secret');
  }
  const grader = findGraderMarker(combined);
  if (grader) {
    errors.push(`contains-grader-marker:${grader}`);
  }
  if (kind !== 'script-draft' && isGenericFluff(content)) {
    errors.push('generic-or-too-short');
  }
  if (kind === 'skill' && !isSafeSkillName(proposal.skillName)) {
    errors.push('invalid-skill-name');
  }
  if (kind === 'script-draft' && !isSafeScriptName(proposal.scriptName)) {
    errors.push('invalid-script-name');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Format one always-on entry (prompt/tool-guidance/skill trigger line) for budget accounting.
 */
export function formatAlwaysOnEntry(lesson, maxLessonChars = 360) {
  if (!lesson) return '';
  if (lesson.kind === 'skill') {
    const cue = truncate(asString(lesson.cue || lesson.rationale || lesson.title), 140);
    return `- [skill:${lesson.skillName}] 当「${cue}」时加载 \`${lesson.skillName}\` 技能（${lesson.id}）`;
  }
  if (lesson.kind === 'memory-lead' || lesson.kind === 'script-draft') {
    return '';
  }
  const body = truncate(asString(lesson.content), maxLessonChars);
  const cue = lesson.cue ? `（触发：${truncate(asString(lesson.cue), 80)}）` : '';
  return `- [${lesson.kind}] ${lesson.title}${cue} (${lesson.id})\n  ${body}`;
}

export function renderGuidanceSection({
  active = [],
  skillTriggers = [],
  pending = [],
  maxActiveChars = 1500,
  maxLessonChars = 360,
  includePending = true,
} = {}) {
  const header = [
    '## Harness Evo — verified workflow guidance',
    'Evidence-backed procedures from prior runs (not project facts; facts live in dsh-memory). User instructions always take priority. Never change requested deliverable shapes.',
  ].join('\n');

  const blocks = [];
  let used = header.length;
  const limit = Math.max(400, Number(maxActiveChars) || 1500);

  const entries = [...active, ...skillTriggers];
  let includedCount = 0;
  for (const lesson of entries) {
    const line = formatAlwaysOnEntry(lesson, maxLessonChars);
    if (!line) continue;
    const cost = line.length + 1;
    if (used + cost > limit) continue;
    blocks.push(line);
    used += cost;
    includedCount += 1;
  }

  const pendingLines = [];
  if (includePending && pending.length > 0) {
    const head = '\nPending proposals from this session (review with harness_evo):';
    if (used + head.length <= limit + 240) {
      pendingLines.push(head);
      for (const lesson of pending.slice(0, 3)) {
        pendingLines.push(`- [${lesson.kind}] ${truncate(lesson.title, 80)} (${lesson.id})`);
      }
    }
  }

  if (includedCount === 0 && pendingLines.length === 0) return '';
  const parts = [header];
  if (blocks.length) parts.push('', ...blocks);
  if (pendingLines.length) parts.push(...pendingLines);
  return parts.join('\n');
}

export function computeActiveChars(lessons, maxLessonChars = 360) {
  let total = 0;
  for (const lesson of Array.isArray(lessons) ? lessons : []) {
    const line = formatAlwaysOnEntry(lesson, maxLessonChars);
    if (line) total += line.length + 1;
  }
  return total;
}

export function canFitBudget(existingActive, candidate, { maxActiveChars = 1500, maxLessonChars = 360 } = {}) {
  const headerReserve = 220;
  const used = computeActiveChars(existingActive, maxLessonChars);
  const add = formatAlwaysOnEntry(candidate, maxLessonChars).length + 1;
  return {
    fits: headerReserve + used + add <= maxActiveChars,
    used: headerReserve + used,
    add,
    limit: maxActiveChars,
  };
}
