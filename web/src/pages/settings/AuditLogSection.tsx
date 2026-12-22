import { ScrollText } from 'lucide-react';
import { useAuditLog } from '../../api/queries';
import { Button, EmptyState } from '../../components/ui';
import { auditLogView, loadMoreError } from '../../lib/audit-log';
import { NO_VALUE, formatAuditDetail, formatDateTime } from '../../lib/format';
import { Section } from './parts';

export function AuditLogSection() {
  const audit = useAuditLog();
  const entries = audit.data?.pages.flatMap((page) => page.entries) ?? [];
  const view = auditLogView({ hasData: Boolean(audit.data), isError: audit.isError, entryCount: entries.length });
  const moreError = loadMoreError({ isFetchNextPageError: audit.isFetchNextPageError, message: audit.error?.message });

  return (
    <Section title="Activity log">
      {view === 'error' ? (
        <p className="px-4 py-3 text-danger-soft">Couldn't load the audit log. {audit.error?.message}</p>
      ) : view === 'loading' ? (
        <p className="px-4 py-3 text-muted">Loading…</p>
      ) : view === 'empty' ? (
        <div className="p-4">
          <EmptyState icon={ScrollText} title="No activity yet." body="Sign-ins, password reveals and project changes show up here." />
        </div>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-md">
              <thead>
                <tr className="border-b border-border-soft text-xs text-muted">
                  <th className="px-4 py-2 font-[550]">Time</th>
                  <th className="px-4 py-2 font-[550]">Action</th>
                  <th className="px-4 py-2 font-[550]">Target</th>
                  <th className="px-4 py-2 font-[550]">IP</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => {
                  const detail = formatAuditDetail(entry.detail);
                  return (
                    <tr key={entry.id} className="border-b border-border-soft align-top last:border-b-0">
                      <td className="px-4 py-2 whitespace-nowrap text-muted">{formatDateTime(entry.at)}</td>
                      <td className="px-4 py-2">
                        <div className="font-mono text-strong">{entry.action}</div>
                        {detail && <div className="mt-0.5 text-xs text-muted">{detail}</div>}
                      </td>
                      <td className="px-4 py-2 font-mono text-text">{entry.target ?? NO_VALUE}</td>
                      <td className="px-4 py-2 font-mono text-muted">{entry.ip ?? NO_VALUE}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {audit.hasNextPage && (
            <div className="flex items-center gap-3 border-t border-border-soft px-4 py-3">
              <Button variant="secondary" loading={audit.isFetchingNextPage} onClick={() => void audit.fetchNextPage()}>
                Load more
              </Button>
              {moreError && (
                <p role="alert" className="text-xs text-danger-soft">
                  {moreError}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </Section>
  );
}
