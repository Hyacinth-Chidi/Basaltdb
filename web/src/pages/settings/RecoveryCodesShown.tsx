import { Download, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Button, Checkbox, CopyButton, Dialog } from '../../components/ui';
import { downloadBlob } from '../../lib/download';

const HEADER = 'Basaltdb recovery codes — each works once';

const downloadText = (filename: string, text: string) => downloadBlob(filename, new Blob([text], { type: 'text/plain' }));

/** Recovery codes, shown this once: the dialog can't be dismissed until they're saved. */
export function RecoveryCodesShown({ codes, title, note, onClose }: { codes: string[]; title: string; note?: string; onClose: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      dismissable={false}
      footer={
        <Button variant="primary" disabled={!saved} onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-3.5">
        <p className="flex items-start gap-2 text-md text-warn">
          <TriangleAlert className="mt-px size-4 shrink-0" aria-hidden="true" />
          <span>{note && `${note} `}Each code signs you in once if you lose your authenticator; they won't be shown again.</span>
        </p>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-control border border-input-border bg-input px-3 py-3 font-mono text-md text-strong">
          {codes.map((code) => (
            <span key={code} data-testid="recovery-code">
              {code}
            </span>
          ))}
        </div>
        <div className="flex gap-2">
          <CopyButton text={codes.join('\n')} label="Copy all" />
          <Button variant="ghost" size="sm" onClick={() => downloadText('basalt-recovery-codes.txt', `${HEADER}\n${codes.join('\n')}\n`)}>
            <Download aria-hidden="true" />
            Download .txt
          </Button>
        </div>
        <Checkbox checked={saved} onChange={setSaved} label="I saved these codes" />
      </div>
    </Dialog>
  );
}
