'use client';

import type { HipExchangeView, HipOverview } from '@healthguard/shared';
import { useLocale, useTranslations } from 'next-intl';
import { useState } from 'react';
import { PageHeader } from '@/components/layout/page-header';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { KindBadge } from '@/components/ui/honest';
import { QueryView } from '@/components/ui/states';
import { Table, Td, Th } from '@/components/ui/table';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { formatDate, formatNumber, formatTime } from '@/lib/utils';

const BAD = new Set(['REFUSED', 'UNREACHED', 'NO_ANSWER', 'REPLY_FAILED']);
const GOOD = new Set(['ANSWERED', 'REPLIED']);

function tone(row: HipExchangeView): 'ok' | 'danger' | 'neutral' {
  if (BAD.has(row.state) || row.errorCode) return 'danger';
  return GOOD.has(row.state) ? 'ok' : 'neutral';
}

/**
 * The integrator's view of Milestone 2: whether this clinic can talk to ABDM,
 * how many visits another facility cannot find yet, and every exchange as one
 * row. No patient is named and no message body is shown.
 */
export default function AbdmPanel() {
  const t = useTranslations('abdmPanel');
  const locale = useLocale();
  const { data: session } = useSession();
  const allowed =
    session?.roles.some((role) => role === 'ORG_ADMIN' || role === 'AUDITOR') ?? false;
  // Each "Older" step reads the rows before the last one shown.
  const [before, setBefore] = useState<string[]>([]);
  const cursor = before.at(-1);
  const overview = useApi<HipOverview>(allowed ? '/abdm/hip/overview' : null);
  const exchanges = useApi<HipExchangeView[]>(
    allowed
      ? `/abdm/hip/exchanges?limit=50${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`
      : null,
  );

  return (
    <div className="grid gap-5">
      <PageHeader title={t('title')} subtitle={session?.activeOrganization?.name} />
      <Alert tone="info">{t('intro')}</Alert>
      {!allowed ? <Alert tone="warn">{t('adminsOnly')}</Alert> : null}
      {allowed ? (
        <Card>
          <CardHeader title={t('standing')} action={<KindBadge kind="CALCULATED" />} />
          <QueryView query={overview}>
            {(data) => (
              <div className="grid gap-3">
                <Alert
                  tone={data.canSend ? 'ok' : 'warn'}
                  title={t(data.canSend ? 'ready' : 'notReady')}
                >
                  {data.blockers.length + data.warnings.length > 0 ? (
                    <ul className="mt-1 list-disc pl-5 text-sm">
                      {[...data.blockers, ...data.warnings].map((note) => (
                        <li key={note.code}>{note.message}</li>
                      ))}
                    </ul>
                  ) : null}
                </Alert>
                {data.linkCodeDelivery === 'desk' ? (
                  <Alert tone="warn">{t('deskCodes')}</Alert>
                ) : null}
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                  {(
                    [
                      ['withRecords', data.visits.withRecords],
                      ['linked', data.visits.linked],
                      ['linking', data.visits.linking],
                      ['failed', data.visits.failed],
                      ['notFindable', data.visits.notFindable],
                      ['noAddress', data.visits.patientHasNoAbhaAddress],
                      ['tokens', data.linkTokensHeld],
                      ['pendingRequests', data.linkRequestsPending],
                      ['consentsGranted', data.consents.granted],
                      ['consentsEnded', data.consents.revoked + data.consents.expired],
                    ] as const
                  ).map(([key, value]) => (
                    <div key={key} className="rounded-lg border border-line p-3">
                      <dt className="text-xs text-muted">{t(key)}</dt>
                      <dd className="text-2xl font-semibold">{formatNumber(value)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </QueryView>
        </Card>
      ) : null}
      {allowed ? (
        <Card>
          <CardHeader
            title={t('exchanges')}
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setBefore([]);
                  void overview.refetch();
                  void exchanges.refetch();
                }}
              >
                {t('refresh')}
              </Button>
            }
          />
          <QueryView query={exchanges}>
            {(rows) =>
              rows.length === 0 ? (
                <p className="text-sm text-muted">{t('none')}</p>
              ) : (
                <div className="grid gap-3">
                  <Table>
                    <thead>
                      <tr>
                        <Th>{t('when')}</Th>
                        <Th>{t('what')}</Th>
                        <Th>{t('state')}</Th>
                        <Th>{t('answer')}</Th>
                        <Th>{t('headers')}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.id}>
                          <Td className="whitespace-nowrap text-xs">
                            {formatDate(row.createdAt, locale)} {formatTime(row.createdAt, locale)}
                          </Td>
                          <Td>
                            <span className="font-medium">{row.kind}</span>{' '}
                            <Badge tone="neutral">
                              {t(row.direction === 'OUTBOUND' ? 'outbound' : 'inbound')}
                            </Badge>
                            <span className="block font-mono text-xs break-all text-muted">
                              {row.path}
                            </span>
                            <span className="block font-mono text-xs break-all text-muted">
                              {row.requestId}
                            </span>
                          </Td>
                          <Td>
                            <Badge tone={tone(row)}>{row.state}</Badge>
                            {row.httpStatus !== null ? (
                              <span className="block text-xs text-muted">
                                HTTP {row.httpStatus}
                              </span>
                            ) : null}
                          </Td>
                          <Td className="text-xs">
                            {row.otherPath ? (
                              <span className="block font-mono break-all text-muted">
                                {row.otherPath}
                                {row.replyStatus !== null ? ` · HTTP ${row.replyStatus}` : ''}
                              </span>
                            ) : null}
                            {row.errorCode ? (
                              <span className="block font-medium">{row.errorCode}</span>
                            ) : null}
                            {row.errorMessage ? (
                              <span className="block">{row.errorMessage}</span>
                            ) : null}
                          </Td>
                          <Td className="font-mono text-xs">
                            {row.bearerPresent !== null ? (
                              <span className="block font-sans">
                                {t(row.bearerPresent ? 'bearer' : 'noBearer')}
                              </span>
                            ) : null}
                            {row.headers.map((header) => (
                              <span key={header.name} className="block">
                                {header.name}: {header.length}
                              </span>
                            ))}
                          </Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                  {rows.length === 50 ? (
                    <div>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const last = rows.at(-1);
                          if (last) setBefore((seen) => [...seen, last.createdAt]);
                        }}
                      >
                        {t('older')}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )
            }
          </QueryView>
        </Card>
      ) : null}
    </div>
  );
}
