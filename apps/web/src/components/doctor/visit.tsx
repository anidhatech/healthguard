'use client';

import type {
  CompletedEncounter,
  EncounterView,
  LinkCodeView,
  OpenEncounterRequest,
  VisitLinkView,
} from '@healthguard/shared';
import { DoorOpen, FileCheck2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { ErrorState, QueryView } from '@/components/ui/states';
import { api } from '@/lib/api';
import { useAction, useApi } from '@/lib/queries';
import { formatDate, formatTime } from '@/lib/utils';

const VISIT_TYPES = ['OUTPATIENT', 'FOLLOW_UP', 'TELECONSULT', 'INPATIENT'] as const;
/** The record types a visit can be stored as. Anything else is shown by its own name. */
const RECORD_TYPES = new Set([
  'Prescription',
  'OPConsultation',
  'DiagnosticReport',
  'ImmunizationRecord',
  'HealthDocumentRecord',
]);
const RECENT = 5;

function NewVisitButton({ patientId, onStarted }: { patientId: string; onStarted: () => void }) {
  const t = useTranslations('visit');
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<OpenEncounterRequest['type']>('OUTPATIENT');
  const [reason, setReason] = useState('');
  const start = useAction(async () => {
    const visit = await api<EncounterView>(`/patients/${patientId}/encounters`, {
      method: 'POST',
      json: { type, ...(reason.trim() ? { reasonForVisit: reason.trim() } : {}) },
    });
    onStarted();
    return visit;
  }, [`/patients/${patientId}`]);
  const close = () => {
    setOpen(false);
    start.reset();
    setType('OUTPATIENT');
    setReason('');
  };
  const input = 'min-h-10 rounded-lg border border-line px-2';
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <DoorOpen aria-hidden className="size-4" /> {t('new')}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => (value ? setOpen(true) : close())}
        title={t('newTitle')}
        description={t('newIntro')}
      >
        <form
          className="grid gap-3 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            start.mutate(undefined, { onSuccess: close });
          }}
        >
          <label className="grid gap-1">
            <span className="font-medium">{t('type')}</span>
            <select
              className={input}
              value={type}
              onChange={(event) => setType(event.target.value as OpenEncounterRequest['type'])}
            >
              {VISIT_TYPES.map((value) => (
                <option key={value} value={value}>
                  {t(`types.${value}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            <span className="font-medium">{t('reason')}</span>
            <input
              className={input}
              maxLength={200}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
            <span className="text-xs text-muted">{t('reasonHint')}</span>
          </label>
          {start.error ? <ErrorState error={start.error} /> : null}
          <Button type="submit" disabled={start.isPending}>
            {t('start')}
          </Button>
        </form>
      </Dialog>
    </>
  );
}

function VisitLine({ visit }: { visit: EncounterView }) {
  const t = useTranslations('visit');
  const locale = useLocale();
  return (
    <span>
      <span className="font-medium">{t(`types.${visit.type}`)}</span>
      {visit.startedAt
        ? ` · ${formatDate(visit.startedAt, locale)}, ${formatTime(visit.startedAt, locale)}`
        : ''}
      {` · ${visit.clinician.displayName}`}
      {visit.reasonForVisit ? ` · ${visit.reasonForVisit}` : ''}
    </span>
  );
}

function OpenVisit({
  patientId,
  visit,
  onEnded,
}: {
  patientId: string;
  visit: EncounterView;
  onEnded: (result: CompletedEncounter) => void;
}) {
  const t = useTranslations('visit');
  const [confirming, setConfirming] = useState(false);
  const end = useAction(async () => {
    const result = await api<CompletedEncounter>(
      `/patients/${patientId}/encounters/${visit.id}/complete`,
      { method: 'POST' },
    );
    // Told here, not after the refresh: this row is gone once the list reloads.
    onEnded(result);
    return result;
  }, [`/patients/${patientId}`]);
  return (
    <div className="grid gap-2 rounded-lg border border-brand-700/30 bg-brand-50 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone="brand">{t('status.IN_PROGRESS')}</Badge>
          <VisitLine visit={visit} />
        </span>
        <Button size="sm" variant="secondary" onClick={() => setConfirming(true)}>
          {t('end')}
        </Button>
      </div>
      <p className="text-xs text-muted">{t('openHint')}</p>
      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('endTitle')}
        description={t('endIntro')}
      >
        <div className="grid gap-3">
          {end.error ? <ErrorState error={end.error} /> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={end.isPending}
              onClick={() => end.mutate(undefined, { onSuccess: () => setConfirming(false) })}
            >
              {t('end')}
            </Button>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {t('keepOpen')}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

/** What was stored when a visit ended, so the doctor knows what can be shared for it. */
function StoredRecords({ result }: { result: CompletedEncounter }) {
  const t = useTranslations('visit');
  if (result.records.length === 0) return <Alert tone="info">{t('nothingStored')}</Alert>;
  return (
    <Alert tone="ok" title={t('stored')}>
      <ul className="mt-1 flex flex-wrap gap-2">
        {result.records.map((record) => (
          <li key={record.hiType}>
            <Badge tone="ok">
              <FileCheck2 aria-hidden className="size-3" />
              {RECORD_TYPES.has(record.hiType) ? t(`records.${record.hiType}`) : record.hiType}
            </Badge>
          </li>
        ))}
      </ul>
    </Alert>
  );
}

const LINK_TONE: Record<VisitLinkView['state'], 'ok' | 'warn' | 'danger' | 'neutral' | 'brand'> = {
  NO_RECORDS: 'neutral',
  NOT_READY: 'neutral',
  NO_ABHA_ADDRESS: 'warn',
  WAITING: 'brand',
  LINKING: 'brand',
  LINKED: 'ok',
  FAILED: 'danger',
};

/** Where the visit stands with ABDM, as stored. Showing it sends nothing. */
function LinkStanding({ link }: { link: VisitLinkView }) {
  const t = useTranslations('visit');
  // A visit with nothing stored has nothing to link: saying so on every row is noise.
  if (link.state === 'NO_RECORDS') return null;
  return (
    <span className="flex flex-wrap items-center gap-1 text-xs text-muted">
      <Badge tone={LINK_TONE[link.state]}>{t(`link.${link.state}`)}</Badge>
      {link.state === 'LINKED' && link.via === 'USER_INITIATED' ? t('linkedByPatient') : null}
      {link.state === 'FAILED' && link.reason ? link.reason : null}
    </span>
  );
}

/**
 * A code the patient asked for from their health app, to be read out to them.
 * It appears only where codes are not sent by SMS, and says so.
 */
function LinkCodes({ patientId }: { patientId: string }) {
  const t = useTranslations('visit');
  const locale = useLocale();
  const codes = useApi<LinkCodeView[]>(`/patients/${patientId}/abdm/link-codes`, {
    refetchEveryMs: 10_000,
  });
  if (!codes.data || codes.data.length === 0) return null;
  return (
    <>
      {codes.data.map((code) => (
        <Alert key={code.id} tone="warn" title={t('linkCode.title')}>
          <p className="mt-1 font-mono text-2xl font-semibold tracking-widest">{code.code}</p>
          <p className="mt-1">{t('linkCode.body')}</p>
          <p className="mt-1 text-xs text-muted">
            {t('linkCode.expires', { time: formatTime(code.expiresAt, locale) })}
            {' · '}
            {t('linkCode.attemptsLeft', { count: code.attemptsLeft })}
          </p>
          <p className="mt-1 text-xs font-medium">{t('linkCode.standIn')}</p>
        </Alert>
      ))}
    </>
  );
}

/**
 * The patient's visits, for a doctor: open one, end it, and see which health
 * records ending it stored. What is prescribed while a visit is open belongs
 * to that visit.
 */
export function VisitPanel({ patientId }: { patientId: string }) {
  const t = useTranslations('visit');
  const visits = useApi<EncounterView[]>(`/patients/${patientId}/encounters`);
  const [ended, setEnded] = useState<CompletedEncounter | null>(null);
  return (
    <Card>
      <QueryView query={visits}>
        {(rows) => {
          const open = rows.filter((visit) => visit.status === 'IN_PROGRESS');
          const past = rows.filter((visit) => visit.status !== 'IN_PROGRESS').slice(0, RECENT);
          return (
            <>
              <CardHeader
                title={t('title')}
                subtitle={open.length === 0 ? t('noneOpen') : undefined}
                action={<NewVisitButton patientId={patientId} onStarted={() => setEnded(null)} />}
              />
              <div className="grid gap-3">
                {open.map((visit) => (
                  <OpenVisit
                    key={visit.id}
                    patientId={patientId}
                    visit={visit}
                    onEnded={setEnded}
                  />
                ))}
                <LinkCodes patientId={patientId} />
                {ended ? <StoredRecords result={ended} /> : null}
                {past.length > 0 ? (
                  <div>
                    <p className="mb-1 text-xs font-medium text-muted">{t('recent')}</p>
                    <ul className="grid gap-1 text-sm">
                      {past.map((visit) => (
                        <li key={visit.id} className="flex flex-wrap items-center gap-2">
                          <Badge tone={visit.status === 'COMPLETED' ? 'neutral' : 'warn'}>
                            {t(`status.${visit.status}`)}
                          </Badge>
                          <VisitLine visit={visit} />
                          <LinkStanding link={visit.link} />
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </>
          );
        }}
      </QueryView>
    </Card>
  );
}
