import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { TransactionRecord } from '../telemetry/types.js';
import { RuntimeLogger } from '../runtime/logger.js';

export const timingsInputShape = {
  limit: z.number().int().min(1).max(50).default(10).describe('Maximum number of recent calls to inspect (1-50, default 10).'),
};

export const timingsEntrySchema = z.object({
  maskMs: z.number().nonnegative(),
  upstreamMs: z.number().nonnegative(),
  unmaskMs: z.number().nonnegative(),
  measureMs: z.number().nonnegative(),
  totalMs: z.number().nonnegative(),
  requestBytes: z.number().int().nonnegative(),
  responseBytes: z.number().int().nonnegative(),
});

export const timingsSchema = z.object({
  calls: z.array(z.object({
    sessionId: z.string(),
    client: z.string(),
    status: z.number().int().nullable(),
    state: z.enum(['active', 'complete']),
    timestamp: z.string(),
    secretCount: z.number().int().nonnegative(),
    timings: timingsEntrySchema.nullable(),
  })),
  summary: z.object({
    count: z.number().int().nonnegative(),
    avgMaskMs: z.number().nonnegative(),
    maxMaskMs: z.number().nonnegative(),
    avgUpstreamMs: z.number().nonnegative(),
    avgTotalMs: z.number().nonnegative(),
    bottleneck: z.enum(['corpgate', 'upstream', 'balanced', 'none']),
  }),
});

export type TimingsSnapshot = z.output<typeof timingsSchema>;
export interface TimingsProvider { getTimings: (limit?: number) => TimingsSnapshot; }

export class TimingsTools {
  private static round = (ms: number): number => Math.round(ms * 10) / 10;

  public static summarize = (records: TransactionRecord[], limit = 10): TimingsSnapshot => {
    const capped = Math.max(1, Math.min(50, Math.trunc(limit)));
    const calls = records.slice(0, capped).map(record => ({
      sessionId: record.sessionId || record.id,
      client: record.request.client || '',
      status: typeof record.response?.status === 'number' ? record.response.status : null,
      state: (record.state === 'active' ? 'active' : 'complete') as 'active' | 'complete',
      timestamp: record.timestamp,
      secretCount: record.interceptedSecrets.length,
      timings: record.timings ? { ...record.timings } : null,
    }));
    const measured = calls.map(call => call.timings).filter((item): item is NonNullable<typeof item> => item !== null);
    if (measured.length === 0) {
      return { calls, summary: { count: 0, avgMaskMs: 0, maxMaskMs: 0, avgUpstreamMs: 0, avgTotalMs: 0, bottleneck: 'none' } };
    }
    const count = measured.length;
    const avgMaskMs = TimingsTools.round(measured.reduce((sum, item) => sum + item.maskMs, 0) / count);
    const maxMaskMs = TimingsTools.round(Math.max(...measured.map(item => item.maskMs)));
    const avgUpstreamMs = TimingsTools.round(measured.reduce((sum, item) => sum + item.upstreamMs, 0) / count);
    const avgTotalMs = TimingsTools.round(measured.reduce((sum, item) => sum + item.totalMs, 0) / count);
    const localAvg = measured.reduce((sum, item) => sum + item.maskMs + item.unmaskMs + item.measureMs, 0) / count;
    const bottleneck = localAvg === 0 && avgUpstreamMs === 0 ? 'none' : localAvg > avgUpstreamMs * 1.5 ? 'corpgate' : avgUpstreamMs > localAvg * 1.5 ? 'upstream' : 'balanced';
    return { calls, summary: { count, avgMaskMs, maxMaskMs, avgUpstreamMs, avgTotalMs, bottleneck } };
  };

  constructor(private server: McpServer, private provider: TimingsProvider, private logger?: RuntimeLogger) {}

  public register = (): void => {
    this.server.registerTool('corpgate_get_timings', {
      title: 'Get CorpGate local performance timings',
      description: 'Read local in-memory request timing breakdowns (CorpGate masking, upstream LLM wait, unmasking, measurement) and bottleneck summary. Metadata and timings only; no secrets, prompts, or bodies.',
      inputSchema: timingsInputShape,
      outputSchema: timingsSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, this.getTimings);
  };

  private getTimings = async (input: { limit: number }): Promise<CallToolResult> => {
    try {
      const snapshot = timingsSchema.parse(this.provider.getTimings(input.limit));
      return { content: [{ type: 'text', text: JSON.stringify(snapshot) }], structuredContent: snapshot };
    } catch (error) {
      this.logger?.error('mcp', 'corpgate_get_timings failed', { error: (error as Error)?.message || 'unknown' });
      return { isError: true, content: [{ type: 'text', text: 'Performance timings are temporarily unavailable.' }] };
    }
  };
}
