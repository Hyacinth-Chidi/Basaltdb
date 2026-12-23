import type { GuardHit, GuardReport } from '@basalt/shared';
import { TriangleAlert } from 'lucide-react';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { formatWhen } from '../../lib/backups';
import { estimateLabel, guardActionLabel, guardHeadline, guardReason, guardTitle } from '../../lib/sql-text';
import { Button, Dialog, Field, Input } from '../ui';

const Statement = ({ text }: { text: string }) => (
  <pre className="max-h-32 overflow-auto rounded-control border border-border bg-code px-3 py-2.5 font-mono text-sm leading-5 break-words whitespace-pre-wrap text-code-text">
    <code>{text}</code>
  </pre>
);

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="rounded-control border border-border bg-panel px-3 py-2.5">
    <p className="text-xs text-muted">{label}</p>
    <p className="mt-0.5 text-lg font-[650] text-strong">{children}</p>
  </div>
);

const LatestBackup = ({ at }: { at: string | null }) => (
  <Fact label="Latest backup you could restore">{at === null ? <span className="text-warn">None yet</span> : formatWhen(at, new Date())}</Fact>
);

function OneHit({ hit, latestBackupAt }: { hit: GuardHit; latestBackupAt: string | null }) {
  return (
    <>
      <p className="-mt-2 pl-[50px] text-sm text-muted">{guardReason(hit)}</p>
      <Statement text={hit.text} />
      <div className="grid grid-cols-2 gap-3">
        <Fact label="Rows affected (estimate)">
          <span className={hit.estimate === null ? 'text-muted' : 'text-danger-soft'}>{estimateLabel(hit.estimate)}</span>
        </Fact>
        <LatestBackup at={latestBackupAt} />
      </div>
    </>
  );
}

function SeveralHits({ hits, latestBackupAt }: { hits: GuardHit[]; latestBackupAt: string | null }) {
  return (
    <>
      <ul aria-label="What this query does" className="flex max-h-72 flex-col gap-3 overflow-y-auto">
        {hits.map((h, i) => (
          <li key={i} className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-[550] break-words text-strong">{guardTitle(h)}</span>
              <span className="shrink-0 text-sm text-danger-soft" title="Rows affected (estimate)">
                {h.estimate === null ? '—' : `${estimateLabel(h.estimate)} ${h.estimate === 1 ? 'row' : 'rows'}`}
              </span>
            </div>
            <Statement text={h.text} />
          </li>
        ))}
      </ul>
      <LatestBackup at={latestBackupAt} />
    </>
  );
}

interface GuardDialogProps {
  projectName: string;
  report: GuardReport;
  onConfirm(): void;
  onCancel(): void;
}

/** Stands between Run and a query that could wipe live data (mockup 05 §4). Nothing has run while this is open. */
export function GuardDialog({ projectName, report, onConfirm, onCancel }: GuardDialogProps) {
  const formId = useId();
  const [typed, setTyped] = useState('');
  const { hits, latestBackupAt } = report;

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (typed === projectName) onConfirm();
  }

  return (
    <Dialog
      open
      onClose={onCancel}
      widthClass="max-w-[520px]"
      title={
        <span className="flex items-center gap-3.5">
          <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-danger-soft/25 bg-danger/10 text-danger-soft">
            <TriangleAlert className="size-[18px]" />
          </span>
          <span className="min-w-0 [overflow-wrap:anywhere]">{guardHeadline(hits)}</span>
        </span>
      }
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="danger" disabled={typed !== projectName}>
            {guardActionLabel(hits)}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="flex flex-col gap-3.5">
        {hits.length === 1 ? <OneHit hit={hits[0]!} latestBackupAt={latestBackupAt} /> : <SeveralHits hits={hits} latestBackupAt={latestBackupAt} />}
        <Field label={<>Type <span className="font-mono text-code-key">{projectName}</span> to run it anyway</>}>
          <Input data-autofocus mono autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}
