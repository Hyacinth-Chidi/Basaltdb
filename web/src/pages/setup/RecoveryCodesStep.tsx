import { Download } from 'lucide-react';
import { useState } from 'react';
import { AuthCardBody, AuthCardFooter, AuthCardHeader } from '../../components/shell/AuthLayout';
import { Button, Checkbox, CopyButton } from '../../components/ui';

function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function RecoveryCodesStep({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = `${codes.join('\n')}\n`;

  return (
    <div>
      <AuthCardHeader
        title="Save your recovery codes"
        description="Each code signs you in once if you lose your authenticator. They won't be shown again."
      />
      <AuthCardBody>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-control border border-input-border bg-input px-3 py-3 font-mono text-md text-strong">
          {codes.map((code) => (
            <span key={code} data-testid="recovery-code">
              {code}
            </span>
          ))}
        </div>
        <div className="flex gap-2">
          <CopyButton text={codes.join('\n')} label="Copy all" />
          <Button variant="ghost" size="sm" onClick={() => downloadText('basalt-recovery-codes.txt', text)}>
            <Download aria-hidden="true" />
            Download .txt
          </Button>
        </div>
        <Checkbox checked={saved} onChange={setSaved} label="I saved these codes somewhere safe" />
      </AuthCardBody>
      <AuthCardFooter>
        <Button variant="primary" disabled={!saved} onClick={onDone}>
          Continue
        </Button>
      </AuthCardFooter>
    </div>
  );
}
