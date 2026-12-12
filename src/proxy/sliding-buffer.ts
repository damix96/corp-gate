import { RestorationMatch } from '../telemetry/response-change-evidence.js';

export interface CompiledSlidingMatcher {
  regex: RegExp | null;
  map: Map<string, string>;
  prefixes: Set<string>;
  maxTokenLength: number;
}

export class SlidingStreamTransformer {
  private input = '';
  private compiled: CompiledSlidingMatcher;
  private inputOffset = 0;
  private outputOffset = 0;

  public static compile = (replacements: ReadonlyArray<{ from: string; to: string }>): CompiledSlidingMatcher => {
    const sorted = [...replacements].filter(value => value.from).sort((a, b) => b.from.length - a.from.length);
    const map = new Map(sorted.map(({ from, to }) => [from, to]));
    const maxTokenLength = sorted.length ? Math.max(...sorted.map(value => value.from.length)) : 1;
    const regex = sorted.length ? new RegExp(sorted.map(({ from }) => from.replace(/\W/g, '\\$&')).join('|'), 'g') : null;
    const prefixes = new Set<string>();
    for (const { from } of sorted) for (let length = 1; length < from.length; length++) prefixes.add(from.slice(0, length));
    return { regex, map, prefixes, maxTokenLength };
  };

  constructor(replacementsOrCompiled: ReadonlyArray<{ from: string; to: string }> | CompiledSlidingMatcher, _windowSize = 64, private onReplace?: (match: RestorationMatch) => void) {
    this.compiled = Array.isArray(replacementsOrCompiled) ? SlidingStreamTransformer.compile(replacementsOrCompiled) : replacementsOrCompiled as CompiledSlidingMatcher;
  }

  public push = (chunk: string): string => {
    this.input += chunk;
    let pending = Math.min(this.input.length, this.compiled.maxTokenLength - 1);
    while (pending && !this.compiled.prefixes.has(this.input.slice(-pending))) pending--;
    let ready = this.input.length - pending;
    if (ready > 0) {
      const last = this.input.charCodeAt(ready - 1);
      if (last >= 0xd800 && last <= 0xdbff && (ready === this.input.length || (this.input.charCodeAt(ready) >= 0xdc00 && this.input.charCodeAt(ready) <= 0xdfff))) ready--;
    }
    if (!ready) return '';
    const emit = this.replace(this.input.slice(0, ready));
    this.input = this.input.slice(ready);
    return emit;
  };

  public flush = (): string => {
    const remaining = this.replace(this.input);
    this.input = '';
    return remaining;
  };

  private replace = (text: string): string => {
    let difference = 0;
    const result = this.compiled.regex ? text.replace(this.compiled.regex, (alias, start: number) => {
      const value = this.compiled.map.get(alias)!;
      this.onReplace?.({ alias, value, start: this.inputOffset + start, end: this.inputOffset + start + alias.length, outputStart: this.outputOffset + start + difference });
      difference += value.length - alias.length;
      return value;
    }) : text;
    this.inputOffset += text.length;
    this.outputOffset += result.length;
    return result;
  };
}
