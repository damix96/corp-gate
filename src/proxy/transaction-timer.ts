import { TransactionTimings } from '../telemetry/types.js';

export class TransactionTimer {
  private started = performance.now();
  private maskMs = 0;
  private upstreamMs = 0;
  private upstreamRecorded = false;
  private unmaskMs = 0;
  private measureMs = 0;

  private round = (ms: number): number => Math.round(ms * 10) / 10;
  public markMask = (start: number): void => { this.maskMs += performance.now() - start; };
  public markUpstream = (start: number): void => { this.upstreamMs += performance.now() - start; this.upstreamRecorded = true; };
  public hasUpstream = (): boolean => this.upstreamRecorded;
  public setUpstream = (ms: number): void => { this.upstreamMs = Math.max(0, ms); this.upstreamRecorded = true; };
  public markUnmask = (start: number): void => { this.unmaskMs += performance.now() - start; };
  public addUnmask = (ms: number): void => { this.unmaskMs += ms; };
  public trackMeasure = <T>(fn: () => T): T => {
    const start = performance.now();
    try { return fn(); }
    finally { this.measureMs += performance.now() - start; }
  };
  public elapsedMs = (): number => Math.round(performance.now() - this.started);
  public snapshot = (requestBytes: number, responseBytes: number): TransactionTimings => ({
    maskMs: this.round(this.maskMs), upstreamMs: this.round(this.upstreamMs), unmaskMs: this.round(this.unmaskMs),
    measureMs: this.round(this.measureMs), totalMs: this.round(performance.now() - this.started),
    requestBytes, responseBytes,
  });
}
