import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpAccessPolicy } from './access-policy.js';
import { VaultCatalogProvider } from './catalog-schema.js';
import { McpHttpRequest } from './http-request.js';
import { SecretInputManager } from '../secret-input/manager.js';
import { TimingsProvider } from './timings-tools.js';
import { RuntimeLogger } from '../runtime/logger.js';

export interface VaultMcpEndpointOptions {
  version: string;
  mcpToken: string;
  input?: SecretInputManager;
  logger?: RuntimeLogger;
  getTimings?: TimingsProvider;
}

export class VaultMcpEndpoint {
  private active = new Set<McpHttpRequest>();
  private access: McpAccessPolicy;
  private closed = false;
  private closing?: Promise<void>;

  constructor(private app: FastifyInstance, private vault: VaultCatalogProvider, private options: VaultMcpEndpointOptions) {
    this.access = new McpAccessPolicy(options.mcpToken);
  }

  public register = (): void => {
    this.app.register(async scope => {
      scope.addHook('onRequest', async (request, reply) => {
        if (!this.access.allowed(request)) await reply.code(403).send({ error: 'MCP access denied' });
        else if (this.closed) await reply.code(503).send({ error: 'MCP endpoint is stopping' });
        else if (request.method !== 'POST') await reply.code(405).header('allow', 'POST').send({ error: 'MCP endpoint accepts POST requests' });
      });
      scope.setErrorHandler((error, request, reply) => {
        this.options.logger?.error('mcp', 'Invalid MCP request', { method: request.method, code: (error as { code?: string }).code });
        return reply.code(400).send({ error: 'Invalid MCP request' });
      });
      scope.route({ method: ['POST', 'GET', 'DELETE', 'OPTIONS'], url: '/mcp', logLevel: 'silent', handler: this.handle });
      scope.addHook('onClose', this.close);
    });
  };

  public getActiveRequestCount = (): number => this.active.size;

  public close = (): Promise<void> => {
    this.closing ??= this.drain();
    return this.closing;
  };

  private drain = async (): Promise<void> => {
    this.closed = true;
    const connections = [...this.active];
    if (!connections.length) return;
    await new Promise<void>(resolve => {
      const timeout = setTimeout(resolve, 5000);
      timeout.unref();
      void Promise.all(connections.map(connection => connection.done)).then(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
    await Promise.all(connections.map(connection => connection.close()));
  };

  private handle = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const manager = this.options.input ?? (this.app.hasDecorator('secretInput') ? this.app.getDecorator<SecretInputManager>('secretInput') : undefined);
    const logger = this.options.logger ?? (this.app.hasDecorator('runtimeLogger') ? this.app.getDecorator<RuntimeLogger | undefined>('runtimeLogger') : undefined);
    const input = manager ? { manager, origin: 'http://' + request.headers.host, logger } : undefined;
    const connection = new McpHttpRequest(this.vault, this.options.version, reply, () => this.active.delete(connection), input, logger, this.options.getTimings);
    this.active.add(connection);
    await connection.handle(request);
  };
}
