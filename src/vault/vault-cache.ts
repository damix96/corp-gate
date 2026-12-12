import { SecretEntry } from '../types/index.js';
import { CompiledSlidingMatcher, SlidingStreamTransformer } from '../proxy/sliding-buffer.js';
import { SecretRepresentation } from './secret-representations.js';
import { ProtectedDiagnostics, SecretRedactor } from './secret-redactor.js';
import { PreparedSecret, TextReplacer } from './text-replacer.js';

export interface VaultSnapshot {
  getInboundReplacements: () => Array<{ from: string; to: string; key?: string }>;
  unmaskInboundText: (text: string) => string;
  compiledSlidingMatcher: CompiledSlidingMatcher;
  diagnostics: ProtectedDiagnostics;
}

export class VaultCache {
  private revision = 0;
  private byValueRevision = -1;
  private byValue = new Map<string, SecretEntry>();
  private cacheRevision = -1;
  private manualSorted: SecretEntry[] = [];
  private autoSorted: SecretEntry[] = [];
  private manualPrepared: PreparedSecret[] = [];
  private allPrepared: PreparedSecret[] = [];
  private snapshotRevision = -1;
  private cachedSnapshot?: VaultSnapshot;

  public bump = (): void => { this.revision++; };
  public getRevision = (): number => this.revision;

  public findByValue = (value: string, manual: Iterable<SecretEntry>, auto: Iterable<SecretEntry>): SecretEntry | undefined => {
    if (this.byValueRevision !== this.revision) {
      this.byValue.clear();
      for (const entry of auto) this.byValue.set(entry.realValue, entry);
      for (const entry of manual) this.byValue.set(entry.realValue, entry);
      this.byValueRevision = this.revision;
    }
    return this.byValue.get(value);
  };

  private ensurePrepared = (manual: Iterable<SecretEntry>, auto: Iterable<SecretEntry>, reps: (s: Pick<SecretEntry, 'alias'>) => readonly SecretRepresentation[]): void => {
    if (this.cacheRevision === this.revision) return;
    this.manualSorted = [...manual].sort((a, b) => b.realValue.length - a.realValue.length);
    this.autoSorted = [...auto].sort((a, b) => b.realValue.length - a.realValue.length);
    this.manualPrepared = TextReplacer.prepare(this.manualSorted, reps);
    this.allPrepared = [...this.manualPrepared, ...TextReplacer.prepare(this.autoSorted, reps)];
    this.cacheRevision = this.revision;
  };

  public activeSecrets = (manual: Iterable<SecretEntry>, auto: Iterable<SecretEntry>, reps: (s: Pick<SecretEntry, 'alias'>) => readonly SecretRepresentation[]): SecretEntry[] => {
    this.ensurePrepared(manual, auto, reps);
    return [...this.manualSorted.filter(s => s.maskInAi), ...this.autoSorted.filter(s => s.maskInAi)];
  };

  public preparedManual = (manual: Iterable<SecretEntry>, auto: Iterable<SecretEntry>, reps: (s: Pick<SecretEntry, 'alias'>) => readonly SecretRepresentation[]): readonly PreparedSecret[] => {
    this.ensurePrepared(manual, auto, reps);
    return this.manualPrepared;
  };

  public preparedAll = (manual: Iterable<SecretEntry>, auto: Iterable<SecretEntry>, reps: (s: Pick<SecretEntry, 'alias'>) => readonly SecretRepresentation[]): readonly PreparedSecret[] => {
    this.ensurePrepared(manual, auto, reps);
    return this.allPrepared;
  };

  public snapshot = (getReplacements: () => Array<{ from: string; to: string; key?: string }>, redactor: SecretRedactor): VaultSnapshot => {
    if (this.cachedSnapshot && this.snapshotRevision === this.revision) return this.cachedSnapshot;
    const replacements = getReplacements();
    const inbound = new Map(replacements.map(({ from, to }) => [from, to]));
    const unmaskInboundText = (text: string) => TextReplacer.unmask(text, inbound);
    const compiledSlidingMatcher = SlidingStreamTransformer.compile(replacements);
    const inboundBytes = replacements.reduce((bytes, { from, to, key }) => bytes + 256 + 2 * (from.length + to.length + (key?.length || 0)), 256);
    this.cachedSnapshot = { getInboundReplacements: () => replacements, unmaskInboundText, compiledSlidingMatcher, diagnostics: redactor.snapshot(unmaskInboundText, inboundBytes) };
    this.snapshotRevision = this.revision;
    return this.cachedSnapshot;
  };
}
