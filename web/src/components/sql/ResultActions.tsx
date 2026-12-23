import type { SqlRunResult } from '@basalt/shared';
import { Copy, Download } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { exportSql } from '../../api/queries';
import { downloadBlob } from '../../lib/download';
import { exportPlan, toCsv, toJson } from '../../lib/sql-text';
import { Button, toast } from '../ui';

const two = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
const failed = (e: unknown, otherwise: string) => toast(e instanceof ApiError ? e.message : otherwise);

/** Copy as JSON and Export CSV for the rows shown, or for the whole query when the grid holds only part of it. */
export function ResultActions({ projectName, result, sent }: { projectName: string; result: SqlRunResult; sent: string }) {
  const [busy, setBusy] = useState<'copy' | 'csv' | null>(null);
  const plan = exportPlan(result);
  const set = result.rows;
  if (!set) return null;

  async function copy(): Promise<void> {
    setBusy('copy');
    try {
      const json = plan.from === 'grid' ? Promise.resolve(toJson(set!.columns, set!.rows)) : exportSql(projectName, sent, 'json').then((f) => f.blob.text());
      // Handed over as a promise: a browser only lets a page write to the clipboard while the click is still fresh.
      const written = navigator.clipboard.write([new ClipboardItem({ 'text/plain': json.then((t) => new Blob([t], { type: 'text/plain' })) })]);
      written.catch(() => {});       // when the export fails, its own message is the useful one
      const rows = plan.from === 'grid' ? set!.rows.length : (JSON.parse(await json) as unknown[]).length;
      await written;
      toast(`Copied ${rows.toLocaleString('en-US')} ${rows === 1 ? 'row' : 'rows'}`);
    } catch (e) {
      failed(e, 'Couldn’t copy the rows. Export them instead.');
    } finally {
      setBusy(null);
    }
  }

  async function exportCsv(): Promise<void> {
    setBusy('csv');
    try {
      if (plan.from === 'grid') {
        downloadBlob(`${projectName}-${stamp(new Date())}.csv`, new Blob([toCsv(set!.columns, set!.rows)], { type: 'text/csv;charset=utf-8' }));
      } else {
        const file = await exportSql(projectName, sent, 'csv');
        downloadBlob(file.filename, file.blob);
      }
    } catch (e) {
      failed(e, 'The export didn’t finish. Try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {plan.note !== null && <span className="text-xs text-faint">{plan.note}</span>}
      <Button variant="ghost" size="sm" onClick={() => void copy()} loading={busy === 'copy'} disabled={busy !== null}>
        {busy !== 'copy' && <Copy aria-hidden="true" />}
        Copy as JSON
      </Button>
      <Button variant="ghost" size="sm" onClick={() => void exportCsv()} loading={busy === 'csv'} disabled={busy !== null}>
        {busy !== 'csv' && <Download aria-hidden="true" />}
        Export CSV
      </Button>
    </>
  );
}
