import crypto from 'node:crypto';

export function now() {
  return Date.now();
}

export function id(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function asString(value) {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

export function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function truncate(value, maxChars = 400) {
  const text = typeof value === 'string' ? value : stringifyCompact(value);
  const limit = Number.isFinite(Number(maxChars)) ? Math.max(0, Math.floor(Number(maxChars))) : 0;
  if (text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, limit);
  return `${text.slice(0, limit - 1)}…`;
}

export function stringifyCompact(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return stringifyCompact(content);
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') parts.push(block);
    else if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

export function normalizeKey(value) {
  return asString(value)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}

export function slugify(value, fallback = 'general') {
  const cleaned = asString(value)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!cleaned) return fallback;
  const asciiSafe = cleaned.replace(/[^a-z0-9_-]/g, '');
  if (asciiSafe && asciiSafe.length >= 2) return asciiSafe.slice(0, 64);
  const hash = crypto.createHash('sha1').update(cleaned).digest('hex').slice(0, 10);
  return `${fallback}-${hash}`;
}

export function sha1Hex(value) {
  return crypto.createHash('sha1').update(String(value ?? '')).digest('hex');
}

export function lossless(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const KNOWN_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const KV_SECRET_RE = /((?:["']?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|client[_-]?secret|secret|password|passwd|private[_-]?key|authorization)["']?)\s*[:=]\s*)(["'`]?)([^\s"'`,;}{)]{8,})\2/gi;
const QUERY_SECRET_RE = /([?&](?:api[_-]?key|apikey|token|access_token|auth|key|password|secret)=)([^&\s#"'`]+)/gi;

export function redactSecrets(input) {
  if (input === null || input === undefined) return '';
  let text = String(input);
  if (!text) return '';
  text = text.replace(PRIVATE_KEY_RE, '<REDACTED_PRIVATE_KEY>');
  text = text.replace(BEARER_RE, '$1 <REDACTED>');
  text = text.replace(KNOWN_KEY_RE, '<REDACTED>');
  text = text.replace(KV_SECRET_RE, (_m, prefix, quote) => `${prefix}${quote}<REDACTED>${quote}`);
  text = text.replace(QUERY_SECRET_RE, '$1<REDACTED>');
  return text;
}

export function hasPotentialSecret(input) {
  const text = String(input ?? '');
  if (!text) return false;
  if (text.includes('<REDACTED')) return false;
  return (
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text) ||
    /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/.test(text) ||
    /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i.test(text) ||
    /(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|\btoken\b|client[_-]?secret|secret|password|passwd|private[_-]?key)\s*[:=]\s*["'`]?[^\s"'`,;}{)]{8,}/i.test(text)
  );
}

/**
 * Extract the first valid JSON object from raw model text.
 * Supports plain JSON, fenced code blocks, and balanced-brace scanning.
 */
export function extractJson(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return null;

  const tryParse = (candidate) => {
    try {
      const value = JSON.parse(candidate);
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(text);
  if (direct) return direct;

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    const fenced = tryParse(fenceMatch[1].trim());
    if (fenced) return fenced;
  }

  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inString) {
        if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParse(text.slice(start, i + 1));
          if (parsed) return parsed;
          break;
        }
      }
    }
  }
  return null;
}

export function extractDomainFromCwd(cwd) {
  const raw = asString(cwd);
  if (!raw) return 'global';
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  return slugify(parts[parts.length - 1] || 'global', 'project');
}
