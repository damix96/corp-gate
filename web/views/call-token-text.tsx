import { useMemo } from 'react';
import { SecretTokenBadge } from './secret-token-badge.js';
import { SessionLiteral } from './session-literal.js';
import type { SessionAlias } from '../models/session-aliases.js';

interface CallTokenTextProps { text: string; secretsMap?: Map<string, Partial<SessionAlias> & { key: string }>; }

const DEFAULT_TOKEN_REGEX = /\$\$\{<[^<>]+>\}/g;
const matcherCache = new WeakMap<Map<string, Partial<SessionAlias> & { key: string }>, RegExp>();

const getMatcher = (secretsMap?: Map<string, Partial<SessionAlias> & { key: string }>): RegExp => {
  if (!secretsMap?.size) return DEFAULT_TOKEN_REGEX;
  let cached = matcherCache.get(secretsMap);
  if (!cached) {
    const aliases = [...secretsMap.keys()].filter(k => k.startsWith('$$')).sort((a, b) => b.length - a.length);
    cached = aliases.length ? new RegExp(aliases.map(a => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).concat('\\$\\$\\{<[^<>]+>\\}').join('|'), 'g') : DEFAULT_TOKEN_REGEX;
    matcherCache.set(secretsMap, cached);
  }
  return cached;
};

export const CallTokenText = ({ text, secretsMap }: CallTokenTextProps) => {
  const regex = useMemo(() => getMatcher(secretsMap), [secretsMap]);
  if (typeof text !== 'string') return null;
  if (!text.includes('$$')) return <><SessionLiteral key="text-0" text={text} /></>;
  const parts: React.ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(regex)) {
    parts.push(<SessionLiteral key={`text-${offset}`} text={text.slice(offset, match.index)} />);
    const entry = secretsMap?.get(match[0]);
    parts.push(<SecretTokenBadge key={match.index} token={match[0]} baseKey={entry?.key} realValue={entry?.realValue} format={entry?.format} entryExists={Boolean(entry)} valueHidden={entry?.valueHidden} />);
    offset = match.index! + match[0].length;
  }
  parts.push(<SessionLiteral key={`text-${offset}`} text={text.slice(offset)} />);
  return <>{parts}</>;
};
