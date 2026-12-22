import { HarnessEvo, SECTION_NAME, SECTION_ORDER } from './lib/engine.js';
import { lossless, truncate } from './lib/util.js';

export const inject = ['llm', 'systemPrompt'];

function summarizeLesson(lesson) {
  return {
    id: lesson.id,
    version: lesson.version,
    track: lesson.track,
    kind: lesson.kind,
    scope: lesson.scope,
    domain: lesson.domain,
    title: lesson.title,
    cue: truncate(lesson.cue, 160),
    status: lesson.status,
    verdict: lesson.verdict,
    confidence: lesson.confidence,
    skillName: lesson.skillName,
    scriptName: lesson.scriptName,
    draftPath: lesson.draftPath,
    memoryLayer: lesson.memoryLayer,
    memoryFile: lesson.memoryFile,
    memoryPath: lesson.memoryPath,
    rejectReason: lesson.rejectReason || undefined,
    applications: lesson.applications || 0,
    evidenceCount: lesson.evidence?.length || 0,
    content: truncate(lesson.content, 300),
    updatedAt: lesson.updatedAt,
  };
}

function buildToolDefinition(loop) {
  return {
    name: 'harness_evo',
    description:
      'Review and steer dsh-harness-evo: check status/budget, run dual-track INV/DOM reflection with blind anonymized Propose-Probe-Compose attribution, inspect or manage lessons, roll back edits, refresh frozen session guidance, or list script drafts and dsh-memory leads.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'status',
            'reflect',
            'list',
            'read',
            'apply',
            'deactivate',
            'reject',
            'rollback',
            'promote_to_memory',
            'refresh_prompt',
            'export_drafts',
          ],
          description: 'Operation to execute.',
        },
        lessonId: { type: 'string', description: 'Lesson id (evo_...), required for read/apply/deactivate/reject/rollback/promote_to_memory.' },
        kind: {
          type: 'string',
          enum: ['skill', 'script-draft', 'memory-lead', 'tool-guidance', 'prompt'],
          description: 'Optional list filter.',
        },
        status: { type: 'string', enum: ['candidate', 'active', 'promoted', 'rejected'], description: 'Optional list filter.' },
        domain: { type: 'string', description: 'Optional domain filter or override for reflect/export_drafts.' },
        scope: { type: 'string', enum: ['global', 'domain'], description: 'Optional list filter.' },
        layer: { type: 'string', enum: ['global', 'project'], description: 'promote_to_memory: target dsh-memory layer.' },
        file: { type: 'string', description: 'promote_to_memory: target .md shard filename (e.g. harness-lessons.md).' },
        header: { type: 'string', description: 'promote_to_memory: optional first-line comment when creating a new shard.' },
        content: { type: 'string', description: 'promote_to_memory: optional formatted entry text override.' },
        force: { type: 'boolean', description: 'reflect: bypass substance/friction/card-summon gates.' },
        reason: { type: 'string', description: 'Note recorded in lesson history (and fed back on reject).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const action = args?.action;
      const agentId = loop.sessionIdOf(exec?.agent);

      if (action === 'status') {
        return lossless(loop.status(agentId));
      }
      if (action === 'refresh_prompt') {
        loop.refreshSessionPrompt(agentId);
        return lossless({ ok: true, refreshedSessionId: agentId || 'all' });
      }
      if (action === 'export_drafts') {
        await loop.ready;
        return lossless(loop.exportDrafts(args.domain || ''));
      }
      if (action === 'list') {
        await loop.ready;
        const lessons = loop.store.list({
          kind: args.kind,
          status: args.status,
          domain: args.domain,
          scope: args.scope,
          limit: 50,
        });
        return lossless({ count: lessons.length, lessons: lessons.map(summarizeLesson) });
      }
      if (action === 'reflect') {
        const session = exec?.agent?.session || loop.sessionFor(agentId);
        if (!session) {
          return lossless({ ok: false, error: 'reflect requires a tracked agent session context' });
        }
        await loop.ready;
        return lossless(await loop.run(session, 'manual', { force: args.force === true, domain: args.domain || '' }));
      }

      await loop.ready;
      const lesson = loop.store.byId(args.lessonId);
      if (!lesson) {
        return lossless({ ok: false, error: `lesson not found: ${args.lessonId || '(missing lessonId)'}` });
      }
      if (action === 'read') return lossless(lesson);

      let result;
      if (action === 'apply') {
        result = loop.activate(lesson, args.reason || 'tool', { sessionId: agentId });
      } else if (action === 'deactivate') {
        result = loop.deactivate(lesson, args.reason || 'tool', { sessionId: agentId });
      } else if (action === 'reject') {
        result = loop.reject(lesson, args.reason || 'tool', { sessionId: agentId });
      } else if (action === 'rollback') {
        result = loop.rollback(lesson, args.reason || 'tool', { sessionId: agentId });
      } else if (action === 'promote_to_memory') {
        const session = exec?.agent?.session || loop.sessionFor(agentId);
        const agentObj = exec?.agent || (session ? { id: session.id, session, cwd: loop.cwdOfSession(session) } : undefined);
        result = await loop.promoteToMemory(lesson, {
          agent: agentObj,
          layer: args.layer || '',
          file: args.file || '',
          header: args.header || '',
          content: args.content || '',
          reason: args.reason || 'tool',
        });
      } else {
        return lossless({ ok: false, error: `unknown action: ${action}` });
      }

      if (!result.ok) {
        return lossless({ ...result, lesson: summarizeLesson(lesson) });
      }
      await Promise.all([loop.store.saveLessons(), loop.store.saveDomainIndex(lesson.domain)]);
      return lossless({ ok: true, ...result, lesson: summarizeLesson(lesson) });
    },
    output: {
      schema: { type: 'object' },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    },
  };
}

/**
 * dsh-harness-evo — friction-gated, cache-safe Harness² self-improvement plugin for DSH.
 */
export function apply(ctx, config = {}) {
  const loop = new HarnessEvo(ctx, config);

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    interpolate: false,
    text: (assembleContext) => loop.promptText(assembleContext),
  });

  ctx.on('session/event', (session, event) => loop.handleEvent(session, event));

  // Use callback context argument for optional/soft-injected services (DSH 0.3 contract).
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (toolCtx) => {
      if (!toolCtx?.tools?.register) return;
      const disposeTool = toolCtx.tools.register(buildToolDefinition(loop));
      return () => {
        try {
          if (typeof disposeTool === 'function') disposeTool();
        } catch {
          /* ignore */
        }
      };
    });
    ctx.inject(['skills'], (skillCtx) => {
      if (!skillCtx?.skills) return;
      loop.setSkillsService(skillCtx.skills);
      return () => loop.setSkillsService(null);
    });
    ctx.inject(['dshMemory'], (memCtx) => {
      if (!memCtx?.dshMemory) return;
      loop.setMemoryService(memCtx.dshMemory);
      return () => loop.setMemoryService(null);
    });
  } else {
    if (ctx.tools?.register) ctx.tools.register(buildToolDefinition(loop));
    if (ctx.skills) loop.setSkillsService(ctx.skills);
    if (ctx.dshMemory) loop.setMemoryService(ctx.dshMemory);
  }

  ctx.effect(async () => {
    await loop.ready;
    return async () => {
      await loop.dispose();
    };
  });
}
