import type { PublicHostRequest, SettingsView } from '@basalt/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { useSettings } from '../../api/queries';
import { Button, Field, Input, toast } from '../../components/ui';
import { Section } from './parts';

function PublicHostForm({ settings }: { settings: SettingsView }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState(settings.publicHostIsDefault ? '' : settings.publicHost);
  const hint = `Used in “Hosted elsewhere” URLs. Defaults to ${window.location.hostname}.`;

  const save = useMutation({
    mutationFn: (publicHost: string | null) => api<void>('/api/settings/public-host', { method: 'PUT', body: { publicHost } satisfies PublicHostRequest }),
    onSuccess: async (_data, publicHost) => {
      await queryClient.invalidateQueries({ queryKey: ['settings'] });
      if (publicHost === null) setValue('');
      toast(publicHost === null ? 'Public host reset to the default' : 'Public host saved');
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    save.mutate(value.trim() === '' ? null : value.trim());
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 px-4 py-3">
      <Field label="Public host" hint={hint} error={save.error?.message}>
        <Input value={value} onChange={(e) => setValue(e.target.value)} placeholder={hint} spellCheck={false} autoCapitalize="none" />
      </Field>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" loading={save.isPending && save.variables !== null}>
          Save
        </Button>
        <Button variant="ghost" disabled={save.isPending} onClick={() => save.mutate(null)}>
          Use default
        </Button>
      </div>
    </form>
  );
}

export function PublicHostSection() {
  const settings = useSettings();
  return (
    <Section title="Public address">
      {settings.data ? (
        <PublicHostForm key={`${settings.data.publicHost}|${settings.data.publicHostIsDefault}`} settings={settings.data} />
      ) : (
        <p className={settings.isError ? 'px-4 py-3 text-danger-soft' : 'px-4 py-3 text-muted'}>
          {settings.isError ? `Couldn't load the settings. ${settings.error.message}` : 'Loading…'}
        </p>
      )}
    </Section>
  );
}
