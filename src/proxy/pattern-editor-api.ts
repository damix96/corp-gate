import { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PatternEngine } from '../vault/pattern-engine.js';
import { LabelTemplate } from '../vault/label-template.js';

const caseFlag = z.union([z.boolean(), z.literal(0), z.literal(1)]).optional();

export const patternFields = z.object({ label_template: z.string().min(1).max(512).nullable().optional(), name: z.string().trim().min(1), pattern: z.string().min(1), type: z.string().trim().min(1).default('custom'), case_sensitive: caseFlag, enabled: z.union([z.literal(0), z.literal(1)]) });

const validatePatternDraft = (pattern: string, caseSensitive: unknown, reply: { status: (code: number) => { send: (body: unknown) => unknown } }): boolean => {
  if (/^\/.*\/[a-z]*$/s.test(pattern) || !PatternEngine.isValidRegex(pattern, Boolean(caseSensitive))) {
    reply.status(400).send({ error: 'Enter a regex source without /…/ delimiters or flags' });
    return false;
  }
  return true;
};

export class PatternEditorApi {
  constructor(private app: FastifyInstance, private engine: PatternEngine) {}

  register = () => {
    this.app.post('/api/patterns', async (req, reply) => {
      const parsed = patternFields.omit({ enabled: true }).safeParse(req.body);
      if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues.map(issue => issue.message).join('; ') });
      if (!validatePatternDraft(parsed.data.pattern, parsed.data.case_sensitive, reply)) return;
      try {
        LabelTemplate.validate(parsed.data.pattern, parsed.data.label_template);
        return { success: true, pattern: this.engine.addPattern(parsed.data.name, parsed.data.pattern, parsed.data.type, parsed.data.label_template ?? null, parsed.data.case_sensitive ? 1 : 0) };
      } catch (error) { return reply.status(400).send({ error: (error as Error).message }); }
    });
    this.app.put('/api/patterns/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const parsed = patternFields.extend({ baseline: z.object({ label_template: z.string().nullable().optional(), name: z.string(), pattern: z.string(), type: z.string(), case_sensitive: caseFlag, enabled: z.union([z.literal(0), z.literal(1)]) }) }).safeParse(req.body);
      if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues.map(issue => issue.message).join('; ') });
      const current = this.engine.getPatterns().find(row => row.id === req.params.id);
      if (!current) return reply.status(404).send({ error: 'Rule was deleted. Draft preserved in editor.' });
      const keys = ['name', 'pattern', 'type', 'enabled'] as const;
      if (keys.some(key => current[key] !== parsed.data.baseline[key])) return reply.status(409).send({ error: 'Rule changed after opening. Draft preserved. Close the editor with Cancel and open the latest record.' });
      if (parsed.data.baseline.case_sensitive !== undefined && Boolean(current.case_sensitive) !== Boolean(parsed.data.baseline.case_sensitive)) return reply.status(409).send({ error: 'Rule changed after opening. Draft preserved. Close the editor with Cancel and open the latest record.' });
      if ((current.label_template ?? null) !== (parsed.data.baseline.label_template ?? null)) return reply.status(409).send({ error: 'Template changed after opening. Open the latest record.' });
      const { baseline, ...draft } = parsed.data;
      const caseSensitive = draft.case_sensitive === undefined ? (current.case_sensitive ?? 0) : (draft.case_sensitive ? 1 : 0);
      if (!validatePatternDraft(draft.pattern, caseSensitive, reply)) return;
      try {
        const updated = this.engine.updatePattern(req.params.id, { ...draft, case_sensitive: caseSensitive, label_template: draft.label_template === undefined ? current.label_template : draft.label_template });
        return { success: true, pattern: updated };
      } catch (error) { return reply.status(400).send({ error: (error as Error).message }); }
    });
  };
}
