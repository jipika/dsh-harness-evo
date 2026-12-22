import { redactSecrets, textOfContent, truncate } from './util.js';

const PIECE_LIMIT = 1200;

const CORRECTION_PATTERNS = [
  /不对/,
  /不是这个/,
  /不是这样/,
  /别这样/,
  /不要这样/,
  /错了/,
  /重做/,
  /重来/,
  /重新来/,
  /回退/,
  /改回去/,
  /你漏了/,
  /忘了/,
  /没让你/,
  /不要改/,
  /别再/,
  /\bwrong\b/i,
  /\bnot what i\b/i,
  /\bstop doing\b/i,
  /\bdon'?t do that\b/i,
  /\brevert\b/i,
  /\bundo\b/i,
  /\byou missed\b/i,
  /\byou forgot\b/i,
  /\binstead of\b/i,
  /\bfix that\b/i,
];

export function stripSystemTags(text) {
  return String(text ?? '')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder\s*>/gi, '\n')
    .replace(/<acp\b[^>]*>[\s\S]*?<\/acp\s*>/gi, ' ')
    .replace(/<\/?system-reminder\b[^>]*>/gi, ' ')
    .replace(/<\/?(?:scheduled(?:-task)?|automatic(?:-continuation)?|goal(?:-continuation)?)\b[^>]*>/gi, ' ')
    .replace(/^\s*\[(?:model changed|reasoning effort changed)\b[^\]\r\n]*\]\s*/gim, '')
    .replace(/^\s*\[(?:scheduled|automatic|goal)\b[^\]\r\n]*\]\s*/i, '')
    .replace(/^\s*(?:scheduled|automatic|goal)\b[^:\r\n：]{0,100}[:：]\s*/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isSyntheticUserMessage(rawText) {
  const cleaned = stripSystemTags(rawText);
  if (!cleaned) return true;
  if (/^(?:Speckit\s*(?:完成检查拦截|进度提醒)|Task progress checkpoint:|\[Notice\]\s*All your subagents|\[dsh-memguard\])/i.test(cleaned)) {
    return true;
  }
  return false;
}

function isUserCorrection(rawText) {
  if (isSyntheticUserMessage(rawText)) return false;
  const cleaned = stripSystemTags(rawText);
  if (!cleaned || cleaned.length > 1500) return false;
  return CORRECTION_PATTERNS.some((re) => re.test(cleaned));
}

function formatEventLine(event, callNames) {
  const data = event.data || {};
  switch (event.type) {
    case 'turn/start':
      return `\n[TURN ${data.turn ?? '?'} START]`;
    case 'turn/end':
      return `[TURN ${data.turn ?? '?'} END: ${data.reason?.kind || 'unknown'}]`;
    case 'user/message': {
      const content = data.content ?? data.message?.content;
      const body = redactSecrets(truncate(stripSystemTags(textOfContent(content)), PIECE_LIMIT));
      return body ? `[USER] ${body}` : '';
    }
    case 'assistant/message': {
      const content = data.message?.content;
      const text = redactSecrets(truncate(textOfContent(content), PIECE_LIMIT));
      const calls = (Array.isArray(content) ? content : [])
        .filter((b) => b && b.type === 'tool-call')
        .map((b) => `${b.name}(${redactSecrets(truncate(b.arguments, 260))})`);
      const usage = data.usage
        ? ` (in=${data.usage.inputTokens || 0} out=${data.usage.outputTokens || 0})`
        : '';
      return [text ? `[ASSISTANT${usage}] ${text}` : '', calls.length ? `[ACTION] ${calls.join(' | ')}` : '']
        .filter(Boolean)
        .join('\n');
    }
    case 'tool/call': {
      const name = data.name || 'unknown';
      if (data.callId) callNames.set(data.callId, name);
      return `[ACTION] ${name}: ${redactSecrets(truncate(data.arguments, 360))}`;
    }
    case 'tool/result': {
      const isError = Boolean(data.error || data.message?.isError);
      const toolName = (data.callId && callNames.get(data.callId)) || data.name || 'tool';
      const body = redactSecrets(truncate(textOfContent(data.message?.content), isError ? PIECE_LIMIT : 360));
      if (isError) {
        const errHead = data.error ? `${data.error.name || 'Error'}/${data.error.code || 'ERR'} ${data.error.reason || ''} ` : '';
        return `[ERROR] ${toolName}: ${redactSecrets(errHead)}${body}`;
      }
      return `[OBSERVATION] ${toolName}: ${body}`;
    }
    default:
      return '';
  }
}

/**
 * Fold committed session events into a redacted structured trajectory and collect friction metrics.
 */
export function buildTranscript(events, { maxChars = 24000 } = {}) {
  const stats = {
    events: 0,
    turns: 0,
    steps: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolErrors: 0,
    repeatedToolErrors: 0,
    userCorrections: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  const callNames = new Map();
  const errorCountByTool = new Map();
  const lines = [];

  for (const event of Array.isArray(events) ? events : []) {
    if (!event || !event.type) continue;
    stats.events += 1;
    if (event.type === 'turn/start') stats.turns += 1;
    if (event.type === 'step/start') stats.steps += 1;
    if (event.type === 'user/message') {
      stats.userMessages += 1;
      const content = event.data?.content ?? event.data?.message?.content;
      if (isUserCorrection(textOfContent(content))) stats.userCorrections += 1;
    }
    if (event.type === 'assistant/message') {
      stats.assistantMessages += 1;
      stats.inputTokens += event.data?.usage?.inputTokens || 0;
      stats.outputTokens += event.data?.usage?.outputTokens || 0;
    }
    if (event.type === 'tool/call') {
      stats.toolCalls += 1;
      if (event.data?.callId && event.data?.name) callNames.set(event.data.callId, event.data.name);
    }
    if (event.type === 'tool/result' && (event.data?.error || event.data?.message?.isError)) {
      stats.toolErrors += 1;
      const toolName = (event.data?.callId && callNames.get(event.data.callId)) || event.data?.name || 'tool';
      const next = (errorCountByTool.get(toolName) || 0) + 1;
      errorCountByTool.set(toolName, next);
      if (next >= 2) stats.repeatedToolErrors = Math.max(stats.repeatedToolErrors, next);
    }

    const line = formatEventLine(event, callNames);
    if (line) lines.push(line);
  }

  // Keep the latest trajectory lines when exceeding maxChars so recent turns are never lost.
  const kept = [];
  let size = 0;
  let truncated = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const cost = line.length + (kept.length ? 1 : 0);
    if (kept.length > 0 && size + cost > maxChars) {
      truncated = true;
      break;
    }
    if (kept.length === 0 && line.length > maxChars) {
      kept.push(line.slice(line.length - maxChars));
      size = maxChars;
      truncated = i > 0;
      break;
    }
    kept.push(line);
    size += cost;
  }
  kept.reverse();
  if (truncated) {
    kept.unshift(`…[earlier trajectory omitted; kept latest ${size} chars]`);
  }

  return { stats, text: redactSecrets(kept.join('\n')) };
}

export function isWorthReflecting(stats, { minEvents = 6 } = {}) {
  if (!stats || stats.events < minEvents) return false;
  if (stats.userMessages === 0) return false;
  return stats.assistantMessages > 0 || stats.toolCalls > 0;
}

export function detectFriction(stats, {
  minToolErrors = 2,
  minRepeatedToolErrors = 2,
  minSteps = 10,
  minUserCorrections = 1,
} = {}) {
  if (!stats) return { triggered: false, reasons: [] };
  const reasons = [];
  if ((stats.toolErrors || 0) >= minToolErrors) reasons.push(`toolErrors=${stats.toolErrors}`);
  if ((stats.repeatedToolErrors || 0) >= minRepeatedToolErrors) reasons.push(`repeatedToolErrors=${stats.repeatedToolErrors}`);
  if ((stats.steps || 0) >= minSteps) reasons.push(`steps=${stats.steps}`);
  if ((stats.userCorrections || 0) >= minUserCorrections) reasons.push(`userCorrections=${stats.userCorrections}`);
  return { triggered: reasons.length > 0, reasons };
}
