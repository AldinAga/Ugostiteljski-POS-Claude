'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import type { CrashReportSample } from '@pos/contracts';
import { useCrashReport } from '@/hooks/useApi';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import { formatDateTime } from '@/lib/format';

/**
 * Renders one sample's fields as plain text only. Every value here comes from an
 * anonymous, unauthenticated ingest payload (`stack`, `route`, `userAgent`, the
 * error message itself) — never `dangerouslySetInnerHTML`, never interpolated
 * into markup or a URL (e.g. no link built from `route`). JSX text children are
 * escaped by React, which is exactly the property this component relies on.
 */
function SampleCard({ title, sample }: { title: string; sample: CrashReportSample }) {
  return (
    <section className="bg-white dark:bg-gray-800 rounded-lg shadow p-6 space-y-4">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h2>

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
        <div>
          <dt className="text-gray-500 dark:text-gray-400">Naziv greške</dt>
          <dd className="text-gray-900 dark:text-white font-mono break-words">
            {sample.errorName}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-gray-400">Vrijeme (klijent, nepouzdano)</dt>
          <dd className="text-gray-900 dark:text-white">{formatDateTime(sample.occurredAt)}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-gray-500 dark:text-gray-400">Poruka</dt>
          <dd className="text-gray-900 dark:text-white break-words">{sample.errorMessage}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-gray-500 dark:text-gray-400">Ruta</dt>
          <dd className="text-gray-900 dark:text-white font-mono break-words">{sample.route}</dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-gray-400">User agent</dt>
          <dd className="text-gray-900 dark:text-white break-words">{sample.userAgent ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-gray-400">Viewport</dt>
          <dd className="text-gray-900 dark:text-white">
            {sample.viewport ? `${sample.viewport.width} × ${sample.viewport.height}` : '—'}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-gray-400">Online</dt>
          <dd className="text-gray-900 dark:text-white">
            {sample.online === null ? '—' : sample.online ? 'Da' : 'Ne'}
          </dd>
        </div>
      </dl>

      <div>
        <p className="text-gray-500 dark:text-gray-400 text-sm mb-1">Stack</p>
        {sample.stack ? (
          <pre className="text-xs font-mono bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg p-3 overflow-x-auto whitespace-pre-wrap break-words">
            {sample.stack}
          </pre>
        ) : (
          <p className="text-sm text-gray-500 dark:text-gray-400">—</p>
        )}
      </div>

      <div>
        <p className="text-gray-500 dark:text-gray-400 text-sm mb-1">Component stack</p>
        {sample.componentStack ? (
          <pre className="text-xs font-mono bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg p-3 overflow-x-auto whitespace-pre-wrap break-words">
            {sample.componentStack}
          </pre>
        ) : (
          <p className="text-sm text-gray-500 dark:text-gray-400">—</p>
        )}
      </div>
    </section>
  );
}

export default function CrashReportDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const { data, isLoading, isError, error, refetch } = useCrashReport(id);

  return (
    <div className="space-y-6">
      <div>
        <Link href="/dashboard/crash-reports" className="text-sm text-primary-600 hover:underline">
          ← Nazad na listu
        </Link>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white mt-2">
          Detalji crash izvještaja
        </h1>
      </div>

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState
          error={error}
          onRetry={() => refetch()}
          testId="crash-report-detail-error"
        />
      ) : !data ? (
        <DataErrorState
          error={error}
          onRetry={() => refetch()}
          testId="crash-report-detail-error"
        />
      ) : (
        <>
          <section className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-3 text-sm">
              <div>
                <dt className="text-gray-500 dark:text-gray-400">Aplikacija</dt>
                <dd className="text-gray-900 dark:text-white">{data.app}</dd>
              </div>
              <div>
                <dt className="text-gray-500 dark:text-gray-400">Verzija</dt>
                <dd className="text-gray-900 dark:text-white font-mono">{data.appVersion}</dd>
              </div>
              <div>
                <dt className="text-gray-500 dark:text-gray-400">Broj prijava</dt>
                <dd className="text-gray-900 dark:text-white">{data.reportCount}</dd>
              </div>
              <div>
                <dt className="text-gray-500 dark:text-gray-400">Fingerprint</dt>
                <dd className="text-gray-900 dark:text-white font-mono break-all">
                  {data.fingerprint}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500 dark:text-gray-400">Prvi put viđeno (klijent)</dt>
                <dd className="text-gray-900 dark:text-white">
                  {formatDateTime(data.firstSeenAt)}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500 dark:text-gray-400">Poslednji put viđeno (klijent)</dt>
                <dd className="text-gray-900 dark:text-white">{formatDateTime(data.lastSeenAt)}</dd>
              </div>
              <div>
                <dt className="text-gray-500 dark:text-gray-400">Prvi put primljeno (server)</dt>
                <dd className="text-gray-900 dark:text-white">
                  {formatDateTime(data.firstReportedAt)}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500 dark:text-gray-400">
                  Poslednji put primljeno (server)
                </dt>
                <dd className="text-gray-900 dark:text-white">
                  {formatDateTime(data.lastReportedAt)}
                </dd>
              </div>
            </dl>
          </section>

          <SampleCard title="Prvi primljeni uzorak (nepromjenjiv)" sample={data.firstReceived} />
          <SampleCard title="Poslednji primljeni uzorak" sample={data.lastReceived} />
        </>
      )}
    </div>
  );
}
