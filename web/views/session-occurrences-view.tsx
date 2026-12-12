import { useMemo } from 'react';
import { Badge, Code, Group, Paper, Stack, Text, Tooltip } from '@mantine/core';
import { useLocale } from '../stores/locale-store.js';
import type { SessionStep } from '../stores/types.js';
import { SessionAliases } from '../models/session-aliases.js';
import { SessionOccurrences } from '../models/session-occurrences.js';
import { SessionPayload } from '../models/session-payload.js';
import { SessionFragments } from '../models/session-fragments.js';
import { OccurrenceLines, visibleOccurrenceFields } from './occurrence-lines.js';
import { RestorationView } from './restoration-view.js';

export const SessionOccurrencesView = ({ step, aliases, full, newest }: { step: SessionStep; aliases: SessionAliases; full: boolean; newest: boolean }) => {
  const { t } = useLocale();
  const turns = useMemo(() => SessionOccurrences.turns(step, aliases), [step, aliases]);
  const maskedBody = useMemo(() => SessionPayload.parse(step.maskedPrompt), [step.maskedPrompt]);
  const responseBody = useMemo(() => SessionPayload.responseBody(step.response), [step.response]);
  const finalFields = useMemo(() => SessionOccurrences.fields(responseBody, aliases, 'response'), [responseBody, aliases]);
  const visibleFinal = useMemo(() => visibleOccurrenceFields(finalFields, full), [finalFields, full]);
  const pending = step.state === 'active' || step.responseChanges?.status === 'pending';
  const responseStatus = Number(SessionPayload.object(step.response).status ?? step.status ?? 0);
  const isHttpError = !pending && responseStatus >= 400;
  const errorFields = useMemo(() => isHttpError && !visibleFinal.length && responseBody != null ? visibleOccurrenceFields(finalFields, true) : [], [isHttpError, visibleFinal.length, responseBody, finalFields]);
  const safeResponse = useMemo(() => responseBody != null ? SessionPayload.safe(responseBody) : undefined, [responseBody]);
  const evidence = useMemo(() => SessionFragments.restorations(step.responseChanges?.version === 1 ? step.responseChanges.items || [] : []), [step.responseChanges]);
  const restored = useMemo(() => evidence.windows.reduce((sum, window) => sum + window.matches.length, 0), [evidence]);
  const ordered = useMemo(() => SessionOccurrences.ordered(turns, newest), [turns, newest]);
  const safeMasked = useMemo(() => full && maskedBody != null ? SessionPayload.safe(maskedBody) : undefined, [full, maskedBody]);
  const count = (fields: ReturnType<typeof SessionOccurrences.fields>) => fields.reduce((sum, field) => sum + field.matches.length, 0);
  return <Stack gap="xl" miw={0}>
    {ordered.map(({ turn, sides }) => {
      const visibleRequest = visibleOccurrenceFields(turn.request, full);
      const visibleHistory = visibleOccurrenceFields(turn.response, full);
      return <Stack key={turn.id} gap="md" data-session-turn={turn.index ?? 'unbound'}>
      {sides.map(side => side === 'request' ? <Paper key={side} withBorder p="md" miw={0} data-occurrence-side="request">
        <Stack gap="sm">
          <Group gap="xs"><Text fw={700}>{t('occurrences.request')}{turn.index !== undefined ? ` ${turn.index}` : ''}</Text><Tooltip label={t('occurrences.count')}><Badge size="sm" variant="light" color="gray">{count(turn.request)}</Badge></Tooltip></Group>
          {turn.index === undefined && <Text size="xs" c="dimmed">{t('sessionView.noTurns')}</Text>}
          <OccurrenceLines fields={turn.request} secretsMap={aliases.entries} full={full} />
          {full && !visibleRequest.length && safeMasked != null && <Paper withBorder radius="sm" p="sm" bg="dark.8" miw={0}><Code block fz="xs">{JSON.stringify(safeMasked, null, 2)}</Code></Paper>}
          {!count(turn.request) && (!full || maskedBody == null) && <Text size="sm" c="dimmed">{t(maskedBody == null ? 'exchange.notSaved' : 'occurrences.none')}</Text>}
        </Stack>
      </Paper> : <Paper key={side} withBorder p="md" miw={0} data-occurrence-side="response">
        <Stack gap="sm">
          <Group gap="xs"><Text fw={700}>{t('occurrences.response')}{turn.index !== undefined ? ` ${turn.index}` : ''}</Text><Tooltip label={t('occurrences.count')}><Badge size="sm" variant="light" color="gray">{count(turn.response) + (turn.latest ? count(finalFields) + restored : 0)}</Badge></Tooltip>{turn.latest && isHttpError && <Badge size="sm" variant="light" color="red">HTTP {responseStatus}</Badge>}</Group>
          {visibleHistory.length > 0 && <><Text size="xs" c="dimmed">{t('occurrences.history')}</Text><OccurrenceLines fields={turn.response} secretsMap={aliases.entries} full={full} /></>}
          {turn.latest && <>
            {pending && <Text role="status">{t('exchange.incomingResponse')}</Text>}
            {visibleFinal.length > 0 && <><Text size="xs" c="dimmed">{t('occurrences.savedResponse')}</Text><OccurrenceLines fields={finalFields} secretsMap={aliases.entries} full={full} /></>}
            {!visibleFinal.length && errorFields.length > 0 && <><Text size="xs" c="dimmed">{t('occurrences.savedResponse')}</Text><OccurrenceLines fields={finalFields} secretsMap={aliases.entries} full /></>}
            {!visibleFinal.length && !errorFields.length && (isHttpError || full && !visibleHistory.length) && safeResponse != null && <Paper withBorder radius="sm" p="sm" bg="dark.8" miw={0}><Code block fz="xs">{typeof safeResponse === 'string' ? safeResponse : JSON.stringify(safeResponse, null, 2)}</Code></Paper>}
            {full && restored > 0 && <Text size="xs" c="dimmed">{t('sessionView.restoration')}</Text>}
            <RestorationView step={step} plain hideEmpty={pending || isHttpError || count(turn.response) + count(finalFields) > 0 || (full && (visibleFinal.length > 0 || responseBody != null))} />
          </>}
          {!turn.latest && !count(turn.response) && !full && <Text size="sm" c="dimmed">{t('occurrences.none')}</Text>}
        </Stack>
      </Paper>)}
    </Stack>;
    })}
  </Stack>;
};
