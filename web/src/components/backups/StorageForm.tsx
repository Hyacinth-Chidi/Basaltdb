import type { BackupStorageRequest, BackupStorageView, StorageMode } from '@basalt/shared';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { useSaveBackupStorage, useTestBackupStorage } from '../../api/queries';
import { storageFormState } from '../../lib/backups';
import { formatBytes, formatGb } from '../../lib/format';
import { Badge, Button, Field, Input, Panel, Segmented, Switch, toast } from '../ui';
import { Notice } from './Notice';

const OPTIONS: ReadonlyArray<{ value: StorageMode; label: string }> = [
  { value: 'local', label: 'This VPS' },
  { value: 'r2', label: 'Cloudflare R2' },
  { value: 's3', label: 'Other S3' },
];

const messageOf = (e: unknown, fallback: string): string => (e instanceof ApiError ? e.message : fallback);

interface Result {
  ok: boolean;
  message: string;
}

/** "Where backups go" (mockup 04 §3, §3b): This VPS (the default), Cloudflare R2 or another S3 service. Keys are typed here and sealed by the server. */
export function StorageForm({ view, setupR2 = 0 }: { view: BackupStorageView; setupR2?: number }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const saved = view.remote;
  const [mode, setMode] = useState<StorageMode>(view.mode);
  const [accountId, setAccountId] = useState(saved?.accountId ?? '');
  const [endpoint, setEndpoint] = useState(saved && saved.accountId === null ? saved.endpoint : '');
  const [region, setRegion] = useState(saved && saved.accountId === null ? saved.region : '');
  const [bucket, setBucket] = useState(saved?.bucket ?? '');
  const [prefix, setPrefix] = useState(saved?.prefix ?? '');
  const [accessKeyId, setAccessKeyId] = useState(saved?.accessKeyId ?? '');
  // The secret is only ever what was typed here: the API never returns it.
  const [secret, setSecret] = useState('');
  const [pathStyle, setPathStyle] = useState(saved?.forcePathStyle ?? true);
  const [result, setResult] = useState<Result | null>(null);
  const [connected, setConnected] = useState(false);

  const save = useSaveBackupStorage();
  const test = useTestBackupStorage();

  const secretAccessKey = secret === '' ? undefined : secret;
  const draft: BackupStorageRequest =
    mode === 'local'
      ? { mode }
      : mode === 'r2'
        ? { mode, accountId: accountId.trim(), bucket: bucket.trim(), prefix: prefix.trim(), accessKeyId: accessKeyId.trim(), secretAccessKey }
        : {
            mode, endpoint: endpoint.trim(), region: region.trim(), bucket: bucket.trim(), prefix: prefix.trim(),
            accessKeyId: accessKeyId.trim(), secretAccessKey, forcePathStyle: pathStyle,
          };
  const state = storageFormState(view, draft);
  const secretKnown = saved?.secretSet === true;

  /** Any edit drops the last test result: it no longer describes what is on screen. */
  function edit<T>(set: (v: T) => void): (v: T) => void {
    return (v) => {
      set(v);
      setResult(null);
      setConnected(false);
    };
  }

  function pickMode(next: StorageMode): void {
    if (next === mode) return;
    setMode(next);
    // A secret belongs to one service; don't carry it across.
    setSecret('');
    setResult(null);
    setConnected(false);
  }

  function runTest(): void {
    setResult(null);
    test.mutate(draft, {
      onSuccess: (r) => {
        setResult(r);
        setConnected(r.ok);
      },
      onError: (e) => setResult({ ok: false, message: messageOf(e, 'Couldn’t reach the storage.') }),
    });
  }

  function runSave(): void {
    setResult(null);
    save.mutate(draft, {
      onSuccess: () => {
        setSecret('');
        setConnected(mode !== 'local');
        toast('Saved');
      },
      // The server tested first and changed nothing: show why, in the same box as a failed test.
      onError: (e) => setResult({ ok: false, message: messageOf(e, 'Couldn’t save the storage settings.') }),
    });
  }

  // A request from elsewhere on the page ("Set up Cloudflare R2" in the banner): switch to R2, bring the form into view and focus it.
  const lastAsk = useRef(setupR2);
  useEffect(() => {
    if (setupR2 === lastAsk.current) return;
    lastAsk.current = setupR2;
    setMode((m) => (m === 'local' ? 'r2' : m));
    setResult(null);
    panelRef.current?.scrollIntoView({ block: 'start' });
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>('input:not([readonly])')?.focus());
  }, [setupR2]);

  const badge = connected ? <Badge tone="ok">✓ Connected</Badge> : view.mode === 'local' ? <Badge tone="warn">This VPS only</Badge> : <Badge tone="neutral">Saved</Badge>;
  const busy = save.isPending || test.isPending;
  const placeholder = secretKnown && !state.secretRequired ? 'Saved · type to replace' : undefined;

  const secretField = (
    <Field
      label="Secret access key"
      hint={secretKnown && state.secretRequired ? 'Required again: the saved secret only works with the same account and access key ID.' : undefined}
    >
      <Input
        type="password"
        mono={secret !== ''}
        autoComplete="new-password"
        spellCheck={false}
        required={state.secretRequired}
        placeholder={placeholder}
        value={secret}
        onChange={(e) => edit(setSecret)(e.target.value)}
      />
    </Field>
  );

  return (
    <Panel ref={panelRef} className="flex flex-col gap-3 px-4 py-3.5">
      <h2 className="flex items-center justify-between text-lg font-semibold text-strong">
        Where backups go
        {badge}
      </h2>
      <Segmented aria-label="Where backups go" value={mode} onChange={pickMode} options={OPTIONS} />

      {mode === 'local' ? (
        <>
          <Field
            label="Folder on the VPS"
            hint={`${formatGb(view.local.freeBytes, { trimZero: true })} GB free of ${formatGb(view.local.totalBytes, { trimZero: true })} GB · ${formatBytes(view.local.backupBytes)} used by backups`}
          >
            <Input mono readOnly value={view.local.path} />
          </Field>
          <Notice tone="warn">These backups live on the same disk as your databases. If the VPS is lost, they’re lost too.</Notice>
          <div className="flex justify-end gap-2">
            {view.mode !== 'local' && (
              <Button variant="primary" size="sm" onClick={runSave} loading={save.isPending}>
                Save
              </Button>
            )}
            {view.mode === 'local' && (
              <Button variant="primary" size="sm" onClick={() => pickMode('r2')}>
                Set up Cloudflare R2
              </Button>
            )}
          </div>
          {result !== null && !result.ok && <Notice tone="danger">{result.message}</Notice>}
        </>
      ) : (
        <form
          noValidate
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (state.canSave && !busy) runSave();
          }}
        >
          {mode === 'r2' ? (
            <>
              <p className="text-sm text-muted">Saved off the VPS, so they survive if the VPS is lost. Find these in Cloudflare → R2 → Manage API tokens.</p>
              <Field
                label="Account ID"
                hint={state.endpointPreview ? <>Endpoint: <span className="font-mono break-all text-code-text">{state.endpointPreview}</span></> : '32 lowercase letters and digits (a–f, 0–9).'}
                error={accountId.trim() !== '' && state.endpointPreview === null ? 'The Account ID is 32 lowercase letters and digits (a–f, 0–9).' : undefined}
              >
                <Input mono autoComplete="off" spellCheck={false} value={accountId} onChange={(e) => edit(setAccountId)(e.target.value)} />
              </Field>
            </>
          ) : (
            <>
              <Field label="Endpoint" hint="For example https://s3.eu-central-1.amazonaws.com">
                <Input mono autoComplete="off" spellCheck={false} value={endpoint} onChange={(e) => edit(setEndpoint)(e.target.value)} />
              </Field>
              <Field label="Region">
                <Input mono autoComplete="off" spellCheck={false} value={region} onChange={(e) => edit(setRegion)(e.target.value)} />
              </Field>
            </>
          )}
          <div className="grid grid-cols-2 gap-2.5">
            <Field label="Bucket">
              <Input mono autoComplete="off" spellCheck={false} value={bucket} onChange={(e) => edit(setBucket)(e.target.value)} />
            </Field>
            <Field label={<>Folder <span className="font-normal text-muted">(optional)</span></>}>
              <Input mono autoComplete="off" spellCheck={false} placeholder="e.g. vps-1/" value={prefix} onChange={(e) => edit(setPrefix)(e.target.value)} />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <Field label="Access key ID">
              <Input mono autoComplete="off" spellCheck={false} value={accessKeyId} onChange={(e) => edit(setAccessKeyId)(e.target.value)} />
            </Field>
            {secretField}
          </div>
          <p className="-mt-1 text-xs text-muted">Keys are kept encrypted in Basaltdb, never in a file on the server.</p>
          {mode === 's3' && (
            <details className="group">
              <summary className="cursor-pointer text-sm font-medium text-muted select-none hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                More options
              </summary>
              <div className="mt-2.5">
                <Switch label="Path-style addressing" checked={pathStyle} onChange={edit(setPathStyle)} />
              </div>
            </details>
          )}
          {result !== null && (result.ok ? <Notice tone="ok">✓ {result.message}</Notice> : <Notice tone="danger">{result.message}</Notice>)}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={!state.canTest || busy} loading={test.isPending} onClick={runTest}>
              Test connection
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={!state.canSave || busy} loading={save.isPending}>
              Save
            </Button>
          </div>
        </form>
      )}
    </Panel>
  );
}

