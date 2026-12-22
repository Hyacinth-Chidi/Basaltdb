import type { RestoreJobView } from '@basalt/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchRestoreJob, refreshAfterBackUpNow } from './queries';

afterEach(() => vi.unstubAllGlobals());

function job(status: RestoreJobView['status']): RestoreJobView {
  return { id: 7, mode: 'new', status, step: status === 'running' ? 'loading' : 'done', targetName: 'shop-restore', error: null, startedAt: '2026-12-22T03:00:00Z', finishedAt: null, preBackupId: 9 };
}
function stub(body: RestoreJobView) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })));
}

it('refreshes the projects list and the source project when the job ends', async () => {
  stub(job('succeeded'));
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, 'invalidateQueries');
  await fetchRestoreJob(qc, 7, 'shop');
  expect(spy).toHaveBeenCalledWith({ queryKey: ['projects'] });
  expect(spy).toHaveBeenCalledWith({ queryKey: ['project', 'shop'] });
});

it('refreshes nothing while the job is still running', async () => {
  stub(job('running'));
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, 'invalidateQueries');
  await fetchRestoreJob(qc, 7, 'shop');
  expect(spy).not.toHaveBeenCalled();
});

it('Back up now refreshes the list, the projects, the overview and the nightly card', async () => {
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, 'invalidateQueries');
  await refreshAfterBackUpNow(qc, 'shop');
  for (const queryKey of [['project', 'shop', 'backups'], ['projects'], ['project', 'shop', 'overview'], ['backups', 'summary']]) {
    expect(spy).toHaveBeenCalledWith({ queryKey });
  }
});
