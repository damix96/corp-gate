import { VaultMcpEndpoint } from '../mcp/endpoint.js';
import { RuntimeLogger } from './logger.js';
import { CorpGateRuntime } from './service.js';
import { RuntimeSettings } from './settings.js';

export class RuntimeApplication {
  public static create = (settings = new RuntimeSettings()): CorpGateRuntime => {
    const logger = new RuntimeLogger(settings.logPath);
    return new CorpGateRuntime(settings, (app, vault, options) => new VaultMcpEndpoint(app, vault, {
      version: options.version,
      mcpToken: options.mcpToken,
      logger: options.logger,
      getTimings: options.getTimings,
    }), logger);
  };
}
