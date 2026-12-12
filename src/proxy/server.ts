import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { VaultStore } from '../vault/store.js';
import { CorpGateConfig, SecretEntry } from '../types/index.js';
import { StreamRelay } from './stream-relay.js';
import { HookManager } from '../hooks/manager.js';
import { RequestContext, ResponseContext } from '../hooks/types.js';
import { EventBroadcaster } from '../telemetry/event-broadcaster.js';
import { TransactionRecord, SecretInterception } from '../telemetry/types.js';
import { PatternEngine } from '../vault/pattern-engine.js';
import { DashboardApi } from './dashboard-api.js';
import { SessionResolver } from './session-resolver.js';
import { RouteRegistry } from './route-registry.js';
import { PayloadCodec } from '../protocols/payload-codec.js';
import { TextReplacer } from '../vault/text-replacer.js';
import { UpstreamClient } from './upstream-client.js';
import { AdminAccess } from './admin-access.js';
import { ResponseHeaders } from './response-headers.js';
import { RuntimeSessions } from './runtime-sessions.js';
import { ResponseChangeEvidence } from '../telemetry/response-change-evidence.js';
import { ProtectedResponseProjection } from '../telemetry/protected-response-projection.js';
import { RuntimeActivity } from '../runtime/activity.js';
import { SecretInputPages } from '../secret-input/pages.js';
import { SecretInputEndpoint } from '../secret-input/endpoint.js';
import { SecretInputManager } from '../secret-input/manager.js';
import { SecretInputAccess } from '../secret-input/access.js';
import { VaultSecretInputStorage } from '../secret-input/storage.js';
import { SecretInputBrowser } from '../secret-input/browser-launcher.js';
import { ProtectedEvents } from '../secret-input/protected-events.js';
import { RuntimeSettings } from '../runtime/settings.js'; import { RuntimeLogger } from '../runtime/logger.js';
import { TransactionTimer } from './transaction-timer.js'; import { TimingsTools } from '../mcp/timings-tools.js';

const localPublic = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');
const publicPath = existsSync(localPublic) ? localPublic : path.join(RuntimeSettings.findPackageRoot(), 'public');

export interface LastCallInfo { direction: 'outbound' | 'inbound'; client: string; timestamp: string; rawUrl: string; alias: string; key: string; }

export class CorpGateProxyServer {
  private app: FastifyInstance;
  private vault: VaultStore;
  private patternEngine: PatternEngine;
  private hookManager: HookManager;
  private eventBroadcaster = new ProtectedEvents(event => this.vault.redactProtected(event), text => this.vault.redactProtectedPreview(text));
  private dashboardApi: DashboardApi;
  private sessionResolver = new SessionResolver();
  private payloadCodec = new PayloadCodec();
  private upstreamClient = new UpstreamClient();
  private runtime = new RuntimeSessions(undefined, (sessionId, reason) => this.eventBroadcaster.broadcast({ id: crypto.randomUUID(), type: 'session_removed', timestamp: new Date().toISOString(), client: '', details: { sessionId, reason } }), undefined, record => this.vault.redactProtected(record), () => this.vault.protectionGeneration());
  private config: CorpGateConfig;
  private adminAccess: AdminAccess;
  private startTime = Date.now();
  private activity = new RuntimeActivity();
  constructor(vault?: VaultStore, config?: Partial<CorpGateConfig>, hookManager?: HookManager, inputBrowser?: SecretInputBrowser, private logger?: RuntimeLogger) {
    this.vault = vault ?? new VaultStore();
    this.patternEngine = new PatternEngine(this.vault.getDatabase());
    this.hookManager = hookManager ?? new HookManager();
    this.config = { port: 8767, host: '127.0.0.1', targetApiBase: 'https://api.anthropic.com', confirmationMode: 'auto', storagePath: '', maxBufferWindowChars: 64, ...config };
    this.app = Fastify({ logger: false, bodyLimit: Number.MAX_SAFE_INTEGER });
    this.app.decorate('runtimeLogger', this.logger); this.app.addHook('onError', async (request, _reply, error) => { this.logger?.error('http', error.message || 'Request error', { method: request.method, path: request.url.split('?')[0], statusCode: (error as { statusCode?: number }).statusCode }); });
    const inputAccess = new SecretInputAccess();
    this.adminAccess = new AdminAccess(this.config.host, this.config.adminToken, { hasIntakeGrant: req => Boolean(inputAccess.authorize(req.headers.authorization)), hasPageGrant: req => Boolean(inputAccess.authorizePage(req.headers.cookie)) });
    const inputManager = new SecretInputManager(new VaultSecretInputStorage(this.vault), inputBrowser ?? new SecretInputBrowser(undefined, undefined, this.logger), Date.now, this.adminAccess.getAdminToken(), () => this.adminAccess.issueDashboardTicket(), this.logger);
    new SecretInputEndpoint(this.app, inputManager, inputAccess, req => this.adminAccess.isAuthorized(req)).register();
    this.adminAccess.install(this.app);
    this.app.register(cors, { delegator: this.adminAccess.cors });
    this.app.register(fastifyStatic, { root: publicPath, prefix: '/', wildcard: false, index: false });
    new SecretInputPages(this.app, inputManager, inputAccess).register();
    this.dashboardApi = new DashboardApi(this.app, this.vault, this.patternEngine, this.hookManager, this.eventBroadcaster, () => this.startTime, this.getLastCall, this.getLastTransactionContext, this.getTransactionHistory, this.getTransactionById, record => this.recordTransaction(record), (direction, client, secret) => this.recordInterception(direction, client, secret), () => this.getUpstreamSettings(), (s: { chatBase?: string; anthropicBase?: string }) => this.setUpstreamSettings(s), this.config.demoMode, this.clearTransactionHistory, this.config, this.runtime, this.adminAccess.hasSession, this.adminAccess.hasBearerToken);
    this.dashboardApi.registerRoutes();
    this.app.route({ method: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'], url: '/*', handler: this.handleUniversalProxy });
  }

  public getApp = (): FastifyInstance => this.app;
  public getAdminToken = (): string => this.adminAccess.getAdminToken();
  public getVault = (): VaultStore => this.vault;
  public getSecretInput = (): SecretInputManager => this.app.getDecorator<SecretInputManager>('secretInput');
  public getPatternEngine = (): PatternEngine => this.patternEngine;
  public getHookManager = (): HookManager => this.hookManager;
  public getEventBroadcaster = (): EventBroadcaster => this.eventBroadcaster;
  public getRuntimeSessions = (): RuntimeSessions => this.runtime;
  public getTimings = (limit = 10) => TimingsTools.summarize(this.runtime.records(), limit);
  public getLastCall = (): LastCallInfo | null => {
    const record = this.getLastTransactionContext();
    const secret = record?.interceptedSecrets.at(-1);
    return record && secret ? { direction: secret.direction, client: record.request.client, timestamp: record.timestamp, rawUrl: secret.realValue, alias: secret.alias, key: secret.key } : null;
  };
  public getLastTransactionContext = (): TransactionRecord | null => this.vault.redactProtected(this.runtime.records()[0] || null);
  public getTransactionHistory = (): TransactionRecord[] => this.vault.redactProtected(this.runtime.records());
  public getTransactionById = (id: string): TransactionRecord | undefined => this.vault.redactProtected(this.runtime.find(id));
  public getUpstreamSettings = () => new RouteRegistry(this.vault.getDatabase()).getSettings();
  public setUpstreamSettings = (settings: Record<string, string | undefined>) => new RouteRegistry(this.vault.getDatabase()).updateSettings(settings);
  public listen = async (): Promise<string> => this.app.listen({ port: this.config.port, host: this.config.host });
  public drain = async (timeoutMs = 5000): Promise<void> => this.activity.drain(timeoutMs);
  public abortRequests = (): void => this.activity.abort();
  public closeSecretInput = (): Promise<void> => this.app.hasDecorator('secretInputEndpoint') ? this.app.getDecorator<SecretInputEndpoint>('secretInputEndpoint').close() : Promise.resolve();
  public close = async (): Promise<void> => { this.activity.stopAdmission(); this.eventBroadcaster.close(); await Promise.all([this.closeSecretInput(), this.activity.drain(), this.upstreamClient.close()]); await this.app.close(); this.runtime.clear(); };
  public clearTransactionHistory = (sessionId?: string): void => {
    this.runtime.clear(sessionId);
    if (sessionId === undefined) this.eventBroadcaster.broadcast({ id: crypto.randomUUID(), type: 'sessions_cleared', timestamp: new Date().toISOString(), client: '', details: {} });
  };

  public recordTransaction = (record: TransactionRecord): void => { this.runtime.record(record); this.completed(record, true); };

  private completed = (record: TransactionRecord, latest: boolean): void => this.eventBroadcaster.broadcast({ id: record.id, type: 'transaction_completed', timestamp: record.timestamp, client: record.request.client, details: { sessionId: record.sessionId || record.id, transactionId: record.id, latest, status: record.response?.status, endpoint: record.request.url, targetUrl: record.targetUrl, latencyMs: record.latencyMs, secretCount: record.interceptedSecrets.length } });
  public executeTestPing = (): TransactionRecord => this.dashboardApi.executeTestPing();
  private recordInterception = (direction: 'outbound' | 'inbound', client: string, secret: SecretEntry): void => this.eventBroadcaster.broadcast({ id: crypto.randomUUID(), type: direction === 'outbound' ? 'outbound_masked' : 'inbound_unmasked', timestamp: new Date().toISOString(), client, details: { key: secret.key, alias: secret.alias, realValue: secret.realValue } });

  private checkAndRecord = (text: string, client: string, intercepted: SecretInterception[], direction: 'outbound' | 'inbound'): void => {
    for (const s of this.vault.getAllActiveSecrets()) {
      const match = direction === 'outbound' ? TextReplacer.variants(s).some(value => text.includes(value)) : this.vault.getSecretRepresentations(s).some(form => text.includes(form.alias));
      if (match) {
        this.recordInterception(direction, client, s);
        intercepted.push({ key: s.key, alias: s.alias, realValue: s.realValue, representations: this.vault.getSecretRepresentations(s), count: 1, direction });
      }
    }
  };

  private handleUniversalProxy = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => this.activity.run(async stopping => {
    const disconnect = new AbortController();
    const onClose = (): void => { if (!reply.raw.writableEnded) disconnect.abort(); };
    reply.raw.once('close', onClose);
    if (reply.raw.destroyed) disconnect.abort();
    try { await this.executeProxy(req, reply, AbortSignal.any([stopping, disconnect.signal])); }
    finally { reply.raw.off('close', onClose); }
  });

  private executeProxy = async (req: FastifyRequest, reply: FastifyReply, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    const pathname = req.url.split('?')[0];
    if (pathname.startsWith('/api/')) { reply.status(404).send({ error: 'Unknown API endpoint' }); return; }
    const staticCandidate = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    if (req.method === 'GET' && !staticCandidate.includes('..') && existsSync(path.join(publicPath, staticCandidate))) {
      return reply.sendFile(staticCandidate);
    }
    const timer = new TransactionTimer();
    const routePrefixes = [...this.vault.getDatabase().getAllRoutes().map(route => route.prefix), 'zen'];
    if (!routePrefixes.some(prefix => pathname === '/' + prefix || pathname.startsWith('/' + prefix + '/'))) {
      reply.status(404).send({ error: 'Route not configured in CorpGate' });
      return;
    }

    const txId = crypto.randomUUID();
    const interceptedSecrets: SecretInterception[] = [];
    const userAgent = String(req.headers['user-agent'] || '');
    const clientName = req.url.includes('chat') ? 'OpenCode' : (userAgent.includes('Claude') ? 'Claude Code' : (userAgent.includes('Aider') ? 'Aider' : (userAgent.includes('Cursor') ? 'Cursor' : 'AI Client')));
    const sessionId = this.sessionResolver.resolveSessionId(req, clientName);
    const incomingUrl = req.url;
    const started = new Date().toISOString();
    let responseEvidence = new ResponseChangeEvidence([], text => this.vault.projectProtectedText(text), () => this.vault.protectionGeneration());
    const responseProjection = new ProtectedResponseProjection(this.vault.snapshot().diagnostics, responseEvidence);
    const call = this.runtime.begin({ id: txId, sessionId, timestamp: started, request: { method: req.method, url: incomingUrl, headers: req.headers as Record<string, string>, body: req.body, client: clientName }, interceptedSecrets: [], responseChanges: responseEvidence.snapshot() }, responseProjection);
    const retain = call.current;
    let lastRecord: TransactionRecord | undefined;
    const record = (transaction: TransactionRecord, responseBytes?: number): void => {
      const timings = responseBytes !== undefined ? timer.snapshot(Buffer.byteLength(maskedBody || '', 'utf8'), responseBytes) : undefined;
      lastRecord = { ...transaction, ...(timings ? { timings } : {}), responseChanges: responseEvidence.snapshot(), timestamp: started, request: { ...transaction.request, url: incomingUrl } };
      timer.trackMeasure(() => call.update(lastRecord!));
    };

    const headers: Record<string, string> = {};
    for (const [key, val] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (lower !== 'host' && lower !== 'content-length' && val !== undefined) headers[key] = Array.isArray(val) ? val[0] : val;
    }

    let reqCtx: RequestContext = { method: req.method, url: req.url, headers, body: req.body, client: clientName }; let maskedBody: string | undefined = undefined; let upstreamStart = 0;
    try {
    reqCtx = await this.hookManager.runBeforeOutboundRequest(reqCtx);
    signal.throwIfAborted();

    let inbound = this.vault.snapshot();
    responseEvidence = new ResponseChangeEvidence(inbound.getInboundReplacements(), inbound.diagnostics.project); responseProjection.bind(inbound.diagnostics, responseEvidence);

    if (reqCtx.body !== undefined && reqCtx.body !== null) {
      const maskStart = performance.now();
      try {
        this.vault.beginAutoTouchBatch();
        let mapped: unknown;
        try {
          mapped = this.payloadCodec.request(reqCtx.body, reqCtx.url, text => {
            const remaining = this.vault.maskManualText(text).replace(/\$\$\{<[A-Z0-9_]+>\}/g, ' ');
            this.patternEngine.scanAndAutoDetect(remaining, (match, type, prefix) => this.vault.registerAutoDetectedSecret(match, type, prefix));
            const leafSeen = retain() ? new Set<string>() : undefined;
            return this.vault.maskOutboundText(text, leafSeen ? s => {
              if (leafSeen.has(s.key)) return;
              leafSeen.add(s.key);
              this.recordInterception('outbound', clientName, s);
              interceptedSecrets.push({ key: s.key, alias: s.alias, realValue: s.realValue, representations: this.vault.getSecretRepresentations(s), count: 1, direction: 'outbound' });
            } : undefined);
          });
        } finally { this.vault.flushAutoTouchBatch(); }
        maskedBody = typeof mapped === 'string' ? mapped : JSON.stringify(mapped);
        const nextInbound = this.vault.snapshot();
        if (nextInbound !== inbound) { inbound = nextInbound; responseEvidence = new ResponseChangeEvidence(inbound.getInboundReplacements(), inbound.diagnostics.project); responseProjection.bind(inbound.diagnostics, responseEvidence); }
        maskedBody = await this.hookManager.runAfterOutboundMask(maskedBody, reqCtx);
        signal.throwIfAborted();
      } finally { timer.markMask(maskStart); }
    }

    if (maskedBody !== undefined && !reqCtx.headers['content-type']) reqCtx.headers['content-type'] = 'application/json';

    record({ id: txId, sessionId, timestamp: started, request: reqCtx, maskedPrompt: maskedBody, interceptedSecrets });
    this.eventBroadcaster.broadcast({ id: txId + '-start', type: 'request_started', timestamp: new Date().toISOString(), client: clientName, details: { sessionId, transactionId: txId, endpoint: incomingUrl } });
    const upstream = this.getUpstreamSettings();
    const route = this.sessionResolver.resolveRoute(reqCtx.url, upstream, undefined, this.config.targetApiBase);
    const routePath = reqCtx.url.split('?')[0]; const matchedRoute = upstream.routes.find(r => routePath === '/' + r.prefix || routePath.startsWith('/' + r.prefix + '/')) ?? (routePath === '/zen' || routePath.startsWith('/zen/') ? upstream.routes.find(r => r.id === 'opencode') : undefined); const proxy = matchedRoute ? { proxyMode: matchedRoute.proxy_mode ?? 'direct', httpProxy: matchedRoute.http_proxy ?? '', httpsProxy: matchedRoute.https_proxy ?? '', noProxy: matchedRoute.no_proxy ?? '' } : undefined;
    reqCtx.url = route.forwardPath;
    const targetUrl = route.targetUrl;
    const targetProvider = route.targetProvider;
    const hasBody = reqCtx.method !== 'GET' && reqCtx.method !== 'HEAD' && maskedBody !== undefined;

    let upstreamRes: Response;
    upstreamStart = performance.now();
    try {
      upstreamRes = await this.upstreamClient.fetch(targetUrl, { method: reqCtx.method, headers: reqCtx.headers, body: hasBody ? maskedBody : undefined, signal, proxy });
    } catch (err: any) {
      timer.markUpstream(upstreamStart);
      responseEvidence.finish('not-processed');
      const errText = String(err?.message || err);
      const errCtx: ResponseContext = { status: reply.raw.destroyed ? 499 : 502, headers: {}, body: errText, isStream: false, client: clientName };
      record({ id: txId, sessionId, targetProvider, targetUrl, request: { ...reqCtx, targetUrl }, response: errCtx, interceptedSecrets, timestamp: new Date().toISOString(), latencyMs: timer.elapsedMs(), maskedPrompt: maskedBody }, Buffer.byteLength(errText, 'utf8'));
      reply.status(502).send({ error: 'Gateway upstream connection failed', details: String(err) });
      return;
    }

    if (!upstreamRes.ok) {
      responseEvidence.finish('not-processed');
      const errText = await upstreamRes.text();
      timer.markUpstream(upstreamStart);
      const errHeaders: Record<string, string> = {}; upstreamRes.headers.forEach((val, key) => { errHeaders[key] = val; });
      const errCtx: ResponseContext = { status: upstreamRes.status, headers: errHeaders, body: errText, isStream: false, client: clientName };
      record({ id: txId, sessionId, targetProvider, targetUrl, request: { ...reqCtx, targetUrl }, response: errCtx, interceptedSecrets, timestamp: new Date().toISOString(), latencyMs: timer.elapsedMs(), maskedPrompt: maskedBody }, Buffer.byteLength(errText, 'utf8'));
      ResponseHeaders.apply(upstreamRes.headers, reply);
      if (!reply.hasHeader('content-type')) reply.header('content-type', 'application/json');
      reply.status(upstreamRes.status).send(errText);
      return;
    }

    const contentType = upstreamRes.headers.get('content-type') || ''; const isSse = contentType.includes('text/event-stream');
    const resHeaders: Record<string, string> = {}; upstreamRes.headers.forEach((val, key) => { resHeaders[key] = val; });
    const resCtx: ResponseContext = { status: upstreamRes.status, headers: resHeaders, body: undefined, isStream: isSse, client: clientName };

    if (isSse) {
      const relay = new StreamRelay(inbound, this.hookManager, this.eventBroadcaster, this.config.maxBufferWindowChars);
      const { accumulatedText, sampleStreamChunk, totalChunks, unmaskMs } = await relay.run(upstreamRes, reply, resCtx, { txId, sessionId, client: clientName }, text => { if (retain()) this.checkAndRecord(text, clientName, interceptedSecrets, 'inbound'); }, (body, sampleStreamChunk) => {
        if (!retain()) return false;
        record({ id: txId, sessionId, timestamp: started, targetProvider, targetUrl, request: { ...reqCtx, targetUrl }, response: { ...resCtx, body }, maskedPrompt: maskedBody, interceptedSecrets, sampleStreamChunk });
        return true;
      }, signal, responseEvidence, responseProjection.preview);
      timer.addUnmask(unmaskMs);
      timer.setUpstream(performance.now() - upstreamStart - unmaskMs);
      record({ id: txId, sessionId, targetProvider, targetUrl, request: { ...reqCtx, targetUrl }, response: resCtx, sampleStreamChunk, sampleStreamChunkIndex: 0, interceptedSecrets, timestamp: new Date().toISOString(), latencyMs: timer.elapsedMs(), maskedPrompt: maskedBody }, Buffer.byteLength(accumulatedText, 'utf8'));
      signal.throwIfAborted();
      await this.hookManager.runAfterStream({ totalChunks, accumulatedText, client: clientName });
      return;
    }

    const responseText = await upstreamRes.text();
    timer.markUpstream(upstreamStart);
    const unmaskStart = performance.now();
    const processedRaw = await this.hookManager.runBeforeInboundResponse(responseText, resCtx);
    signal.throwIfAborted();
    const unmask = (text: string, source?: 'tool-arguments'): string => {
      if (retain()) this.checkAndRecord(text, clientName, interceptedSecrets, 'inbound');
      return responseEvidence.restore(text, source || 'response-field');
    };
    let unmaskedResponse: string;
    try { unmaskedResponse = JSON.stringify(this.payloadCodec.response(JSON.parse(processedRaw), unmask)); }
    catch { unmaskedResponse = unmask(processedRaw); }
    const finalResponse = await this.hookManager.runAfterInboundUnmask(unmaskedResponse, resCtx);
    if (finalResponse !== unmaskedResponse) responseEvidence.hookChanged();
    signal.throwIfAborted();
    timer.markUnmask(unmaskStart);
    responseEvidence.finish('complete');

    ResponseHeaders.apply(upstreamRes.headers, reply);
    try { const parsedJson = JSON.parse(finalResponse); resCtx.body = parsedJson; reply.status(upstreamRes.status).send(parsedJson); }
    catch { resCtx.body = finalResponse; if (!reply.hasHeader('content-type')) reply.header('content-type', contentType || 'text/plain'); reply.status(upstreamRes.status).send(finalResponse); }

    record({ id: txId, sessionId, targetProvider, targetUrl, request: { ...reqCtx, targetUrl }, response: resCtx, interceptedSecrets, timestamp: new Date().toISOString(), latencyMs: timer.elapsedMs(), maskedPrompt: maskedBody }, Buffer.byteLength(finalResponse, 'utf8'));
    } catch (error) {
      if (upstreamStart > 0 && !timer.hasUpstream()) timer.markUpstream(upstreamStart);
      const status = Number((error as { statusCode?: number }).statusCode) || 500;
      responseEvidence.finish('interrupted');
      const errBody = { error: status === 404 ? (error as Error).message : 'Gateway request failed' };
      record({ id: txId, sessionId, timestamp: started, request: reqCtx, maskedPrompt: maskedBody, interceptedSecrets, response: { status: reply.raw.destroyed ? 499 : status, headers: {}, body: errBody, isStream: false, client: clientName }, latencyMs: timer.elapsedMs() }, Buffer.byteLength(JSON.stringify(errBody), 'utf8'));
      if (status === 404 && !reply.sent) { reply.status(404).send({ error: (error as Error).message }); return; }
      throw error;
    } finally {
      const latest = retain();
      call.end();
      if (lastRecord) this.completed(lastRecord, latest && Boolean(this.runtime.find(txId)));
    }
  };
}
