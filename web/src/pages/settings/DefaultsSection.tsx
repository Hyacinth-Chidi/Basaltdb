import type { ProjectDefaults } from '@basalt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { useNewProjectOptions, useSettings } from '../../api/queries';
import { Button, Field, Input, Select, Switch, toast } from '../../components/ui';
import { Section } from './parts';

function DefaultsForm({ initial, versions }: { initial: ProjectDefaults; versions: number[] }) {
  const queryClient = useQueryClient();
  const [majorVersion, setMajorVersion] = useState(initial.majorVersion);
  const [connectionLimit, setConnectionLimit] = useState(String(initial.connectionLimit));
  const [backupsEnabled, setBackupsEnabled] = useState(initial.backupsEnabled);
  const [internetAccess, setInternetAccess] = useState(initial.internetAccess);
  const [editorTimeout, setEditorTimeout] = useState(String(initial.editorTimeoutSeconds));

  const save = useMutation({
    mutationFn: (body: ProjectDefaults) => api<void>('/api/settings/defaults', { method: 'PUT', body }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['settings'] }),
        queryClient.invalidateQueries({ queryKey: ['new-project-options'] }),
      ]);
      toast('Defaults saved');
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    save.mutate({
      majorVersion,
      connectionLimit: Number(connectionLimit),
      backupsEnabled,
      internetAccess,
      editorTimeoutSeconds: Number(editorTimeout),
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4 px-4 py-3">
      <div className="grid grid-cols-3 gap-4">
        <Field label="Postgres version">
          <Select value={majorVersion} onChange={(e) => setMajorVersion(Number(e.target.value))}>
            {versions.map((v) => (
              <option key={v} value={v}>
                Postgres {v}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Connection limit" hint="1–500">
          <Input type="number" min={1} max={500} value={connectionLimit} onChange={(e) => setConnectionLimit(e.target.value)} required />
        </Field>
        <Field label="Editor timeout (seconds)" hint="1–600">
          <Input type="number" min={1} max={600} value={editorTimeout} onChange={(e) => setEditorTimeout(e.target.value)} required />
        </Field>
      </div>
      <div className="flex flex-col gap-3">
        <Switch checked={backupsEnabled} onChange={setBackupsEnabled} label="Back up new projects" />
        <Switch checked={internetAccess} onChange={setInternetAccess} label="Allow internet access for new projects" />
      </div>
      {save.error && (
        <p role="alert" className="text-xs text-danger-soft">
          {save.error.message}
        </p>
      )}
      <div>
        <Button type="submit" variant="primary" loading={save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

export function DefaultsSection() {
  const settings = useSettings();
  const options = useNewProjectOptions();
  const ready = settings.data && options.data;
  const failed = settings.error ?? options.error;

  return (
    <Section title="Defaults for new projects">
      {ready ? (
        <DefaultsForm
          key={JSON.stringify(settings.data.defaults)}
          initial={settings.data.defaults}
          versions={[...new Set([...options.data.versions.map((v) => v.majorVersion), settings.data.defaults.majorVersion])].sort((a, b) => a - b)}
        />
      ) : (
        <p className={failed ? 'px-4 py-3 text-danger-soft' : 'px-4 py-3 text-muted'}>
          {failed ? `Couldn't load the defaults. ${failed.message}` : 'Loading…'}
        </p>
      )}
    </Section>
  );
}
