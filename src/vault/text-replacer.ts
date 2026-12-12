import { SecretEntry } from '../types/index.js';
import { SecretRepresentation } from './secret-representations.js';

interface Replacement {
  start: number;
  end: number;
  alias: string;
  priority: number;
  secret: SecretEntry;
}

export interface PreparedSecret {
  secret: SecretEntry;
  priority: number;
  forms: readonly SecretRepresentation[];
}

export class TextReplacer {
  public static variants = (secret: SecretEntry): string[] =>
    [...new Set(Object.values(secret.variants))].filter(Boolean);

  public static prepare = (secrets: Iterable<SecretEntry>, representations: (secret: SecretEntry) => readonly SecretRepresentation[]): PreparedSecret[] => {
    const prepared: PreparedSecret[] = [];
    for (const secret of secrets) {
      const forms: SecretRepresentation[] = [];
      const seen = new Set<string>();
      for (const form of representations(secret)) {
        if (!form.value || seen.has(form.value)) continue;
        seen.add(form.value);
        forms.push(form);
      }
      prepared.push({ secret, priority: secret.storage === 'manual' ? 1 : 0, forms });
    }
    return prepared;
  };

  public static replacePrepared = (text: string, prepared: readonly PreparedSecret[], onMatch?: (secret: SecretEntry) => void): string => {
    if (!text || !prepared.length) return text;
    const candidates: Replacement[] = [];
    for (const { secret, priority, forms } of prepared) {
      if (!secret.maskInAi) continue;
      for (const { value: variant, alias } of forms) {
        let offset = 0;
        while ((offset = text.indexOf(variant, offset)) >= 0) {
          candidates.push({ start: offset, end: offset + variant.length, alias, priority, secret });
          offset += variant.length;
        }
      }
    }
    if (!candidates.length) return text;
    const protectedRanges = text.includes('$${<') ? [...text.matchAll(/\$\$\{<[A-Z0-9_]+>\}/g)].map(match => ({ start: match.index!, end: match.index! + match[0].length })) : [];
    candidates.sort((a, b) => b.priority - a.priority || (b.end - b.start) - (a.end - a.start));
    const accepted: Replacement[] = [];
    for (const match of candidates) {
      if (protectedRanges.some(range => match.start >= range.start && match.end <= range.end) || accepted.some(range => match.start < range.end && match.end > range.start)) continue;
      accepted.push(match);
    }
    if (!accepted.length) return text;
    accepted.sort((a, b) => a.start - b.start);
    let cursor = 0;
    let result = '';
    for (const match of accepted) {
      onMatch?.(match.secret);
      result += text.slice(cursor, match.start) + match.alias;
      cursor = match.end;
    }
    return result + text.slice(cursor);
  };

  public static replace = (text: string, secrets: SecretEntry[], representations: (secret: SecretEntry) => readonly SecretRepresentation[], onMatch?: (secret: SecretEntry) => void): string =>
    TextReplacer.replacePrepared(text, TextReplacer.prepare(secrets, representations), onMatch);

  public static unmask = (text: string, inbound: ReadonlyMap<string, string>): string =>
    text.replace(/\$\$\{<[A-Z0-9_]+>\}/g, alias => inbound.get(alias) ?? alias);

  public static unmaskObject = <T>(obj: T, unmask: (text: string) => string): T => {
    if (typeof obj === 'string') return unmask(obj) as T;
    if (Array.isArray(obj)) return obj.map(item => TextReplacer.unmaskObject(item, unmask)) as T;
    if (obj !== null && typeof obj === 'object') return Object.fromEntries(Object.entries(obj).map(([key, value]) => [key, TextReplacer.unmaskObject(value, unmask)])) as T;
    return obj;
  };
}
