import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { SecretInputManager } from '../secret-input/manager.js';
import { SecretInputError } from '../secret-input/errors.js';
import { inputIdSchema, inputRequestSchema, inputViewSchema, SecretInputView } from '../secret-input/schema.js';
import { RuntimeLogger } from '../runtime/logger.js';

export interface McpSecretInput { manager: SecretInputManager; origin: string; logger?: RuntimeLogger }

export class SecretInputTools {
  constructor(private server: McpServer, private input: McpSecretInput) {}

  public register = (): void => {
    this.server.registerTool('corpgate_open_dashboard', {
      title: 'Open CorpGate dashboard',
      description: 'Open the local CorpGate web dashboard in a browser window. Optional tab parameter: overview, vault, rules.',
      inputSchema: z.object({ tab: z.enum(['overview', 'vault', 'rules']).optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async args => {
      try {
        const result = await this.input.manager.openDashboard(args.tab, this.input.origin);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        const safe = SecretInputError.safe(error).public();
        this.input.logger?.error('mcp', 'corpgate_open_dashboard failed', { code: safe.code, message: safe.message });
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: safe }) }] };
      }
    });
    this.server.registerTool('corpgate_request_secret_input', {
      title: 'Request local secret input',
      description: 'Set named secrets through local human browser input: create missing names and update existing names. Supply names or metadata, never secret values. Operation is set. Reuse idempotencyKey for retries. Returns metadata promptly; launch attempted does not prove a visible form. Input expires after ten minutes.',
      inputSchema: inputRequestSchema,
      outputSchema: inputViewSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, args => this.result(() => this.input.manager.request(args, this.input.origin)));
    this.server.registerTool('corpgate_secret_input_status', {
      title: 'Check local secret input',
      description: 'Read metadata for a local human input request. Never returns entered values. Check after human action; do not wait or poll indefinitely. Unknown requests may belong to an earlier runtime. A completed value change preserves the existing name and token.',
      inputSchema: inputIdSchema,
      outputSchema: inputViewSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, args => this.result(() => this.input.manager.status(args.requestId)));
    this.server.registerTool('corpgate_cancel_secret_input', {
      title: 'Cancel local secret input',
      description: 'Cancel a pending human input request without changing the Vault. A batch already committing cannot be cancelled; check its actual final status.',
      inputSchema: inputIdSchema,
      outputSchema: inputViewSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, args => this.result(() => this.input.manager.cancel(args.requestId)));
  };

  private result = async (action: () => SecretInputView | Promise<SecretInputView>): Promise<CallToolResult> => {
    try {
      const view = inputViewSchema.parse(await action());
      if (view.state === 'failed') {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(view) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(view) }], structuredContent: view };
    } catch (error) {
      const safe = SecretInputError.safe(error).public();
      this.input.logger?.error('mcp', 'Secret input tool failed', { code: safe.code, message: safe.message });
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: safe }) }] };
    }
  };
}
