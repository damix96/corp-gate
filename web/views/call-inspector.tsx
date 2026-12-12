import { useEffect, useMemo, useRef, useState } from 'react';
import { ActionIcon, Badge, Card, CopyButton, Group, SegmentedControl, Select, Stack, Text, Textarea, Tooltip } from '@mantine/core';
import { Check, Copy, Info } from 'lucide-react';
import { useLocale } from '../stores/locale-store.js';
import { navigationStore, useNavigation } from '../stores/navigation-store.js';
import { overviewStore, useOverview } from '../stores/overview-store.js';
import { SessionPayload } from '../models/session-payload.js';
import { SessionAliases } from '../models/session-aliases.js';
import { SessionDump } from './session-dump.js';
import { RelativeTime } from './relative-time.js';
import { SessionOccurrencesView } from './session-occurrences-view.js';
import { CallSecretsPanel } from './call-secrets-panel.js';
import { ActiveOccurrenceContext } from './secret-token-badge.js';

export const CallInspector = () => {
  const { t } = useLocale();
  const nav = useNavigation();
  const overview = useOverview();
  const step = overview.step;
  const inspectorRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [cycle, setCycle] = useState<{ alias: string; index: number; total: number; target: HTMLElement | null } | null>(null);
  const aliases = useMemo(() => new SessionAliases(step || { timestamp: '' }), [step]);
  const masked = useMemo(() => step ? SessionPayload.parse(step.maskedPrompt) : undefined, [step?.maskedPrompt]);
  const used = useMemo(() => step ? aliases.used(masked) : [], [step, aliases, masked]);
  const mode = nav.mode === 'simple' ? 'changes' : overview.contentMode;
  useEffect(() => { setCycle(null); }, [step, overview.displayedSession, mode, nav.messageOrder]);
  if (!step) return <Card withBorder p="lg" w="100%"><Text role="status">{t(overview.loading ? 'sessionView.loading' : 'exchange.savedContentUnavailable')}</Text></Card>;
  const active = step.state === 'active' || step.responseChanges?.status === 'pending';
  const status = SessionPayload.object(step.response).status ?? step.status;
  const statusCode = Number(status);
  const identity = step.sessionId || overview.displayedSession || '—';
  const handleCycle = (alias: string): boolean => {
    const container = contentRef.current;
    if (!container) return false;
    const matches = Array.from(container.querySelectorAll<HTMLElement>('[data-inline-token]')).filter(el => el.dataset.inlineToken === alias);
    if (!matches.length) return false;
    const headerRect = inspectorRef.current?.querySelector<HTMLElement>('[data-substitution-header]')?.getBoundingClientRect();
    const stickyBottom = headerRect && (headerRect.height > 0 || headerRect.bottom > 0) ? headerRect.bottom + 8 : 120;
    const viewportBottom = (typeof window !== 'undefined' ? window.innerHeight : 800) - 16;
    const currentIndex = cycle && cycle.alias === alias && cycle.target ? matches.indexOf(cycle.target) : -1;
    const currentRect = currentIndex >= 0 ? matches[currentIndex].getBoundingClientRect() : null;
    const inViewport = currentRect !== null && currentRect.bottom > stickyBottom && currentRect.top < viewportBottom;
    const firstBelow = matches.findIndex(el => el.getBoundingClientRect().top >= stickyBottom - 4);
    const nextIndex = inViewport ? (currentIndex + 1) % matches.length : (firstBelow >= 0 ? firstBelow : 0);
    const target = matches[nextIndex];
    setCycle({ alias, index: nextIndex, total: matches.length, target });
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    target.focus({ preventScroll: true });
    return true;
  };
  return <Stack ref={inspectorRef} gap="md" w="100%" miw={0} aria-busy={overview.loading} data-session-inspector="occurrences-v2">
    <Group justify="space-between" align="center" gap="xs">
      <Group gap={6} wrap="nowrap" miw={0}>
        <Tooltip label={identity}><Text size="xs" c="dimmed" lineClamp={1}>{t('callHeader.session')} · {identity.slice(0, 24)}{identity.length > 24 ? '…' : ''}</Text></Tooltip>
        <CopyButton value={identity}>{({ copied, copy }) => <ActionIcon disabled={overview.loading} size="sm" variant="subtle" onClick={copy} aria-label={t('callHeader.copySessionId')}>{copied ? <Check size={14} /> : <Copy size={14} />}</ActionIcon>}</CopyButton>
        <Tooltip multiline w={320} label={t('occurrences.scope')}><ActionIcon size="sm" variant="subtle" color="gray" aria-label={t('occurrences.scopeLabel')}><Info size={15} /></ActionIcon></Tooltip>
      </Group>
      <Group gap="xs">{overview.loading ? <Text size="xs" c="dimmed" role="status">{t('sessionView.loadingPrevious')}</Text> : <RelativeTime timestamp={step.timestamp} />}{active && <Badge size="sm">{t('callHeader.executing')}</Badge>}{Boolean(status) && (statusCode >= 400 || nav.mode === 'advanced') && <Badge color={statusCode >= 400 ? 'red' : 'gray'} variant="light">HTTP {String(status)}</Badge>}</Group>
    </Group>
    <Group justify="space-between" gap="xs" inert={overview.loading ? true : undefined}>
      {nav.mode === 'advanced' && <SegmentedControl size="xs" value={mode} onChange={v => overviewStore.setContentMode(v as 'changes' | 'full' | 'json')} data={[{ value: 'changes', label: t('exchange.modeChanges') }, { value: 'full', label: t('exchange.modeFull') }, { value: 'json', label: t('sessionView.technical') }]} aria-label={t('exchange.viewModesAria')} />}
      <Select size="xs" w={160} value={nav.messageOrder} allowDeselect={false} onChange={v => { if (v === 'newest' || v === 'oldest') navigationStore.setMessageOrder(v); }} data={[{ value: 'newest', label: t('exchange.orderNewest') }, { value: 'oldest', label: t('exchange.orderOldest') }]} aria-label={t('exchange.orderAria')} />
    </Group>
    <Stack gap="md" miw={0} inert={overview.loading ? true : undefined} opacity={overview.loading ? 0.5 : 1}>
    <CallSecretsPanel entries={used} available={masked !== undefined && masked !== null} onCycle={handleCycle} activeCycle={cycle} />
    <ActiveOccurrenceContext.Provider value={cycle?.target ?? null}>
    <Stack ref={contentRef} miw={0} data-session-content>
    {mode === 'json' ? <Stack gap="xs">
      <Text size="xs" c="dimmed">{t('sessionView.technicalScope')}</Text>
      <SessionDump label={t('exchange.savedHttpRequest')} value={step.request} />
      <SessionDump label={t('occurrences.sentRequest')} value={masked} />
      <SessionDump label={t('exchange.savedHttpResponse')} value={step.response} />
    </Stack> : <SessionOccurrencesView step={step} aliases={aliases} full={mode === 'full'} newest={nav.messageOrder === 'newest'} />}
    </Stack>
    </ActiveOccurrenceContext.Provider>
    {nav.mode === 'advanced' && active && !overview.loading && !overview.error && overview.streamText && <Stack gap="xs" data-live-response><Textarea label={t('sessionView.livePreview')} description={t('sessionView.livePreviewScope')} value={overview.streamText} readOnly autosize minRows={2} ff="monospace" size="xs" /></Stack>}
    </Stack>
  </Stack>;
};
