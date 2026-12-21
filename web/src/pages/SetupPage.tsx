import type { SetupStartResponse } from '@basalt/shared';
import { useState } from 'react';
import { AuthLayout } from '../components/shell/AuthLayout';
import { cx } from '../components/ui/cx';
import { AccountStep } from './setup/AccountStep';
import { AuthenticatorStep } from './setup/AuthenticatorStep';
import { RecoveryCodesStep } from './setup/RecoveryCodesStep';
import { RecoveryKitStep } from './setup/RecoveryKitStep';

const STEPS = ['Account', 'Authenticator', 'Recovery codes', 'Recovery kit'];

function StepIndicator({ current }: { current: number }) {
  return (
    <ol aria-label="Setup progress" className="flex items-center gap-1.5 border-b border-border px-5 py-3 text-xs">
      {STEPS.map((name, i) => (
        <li
          key={name}
          aria-current={i === current ? 'step' : undefined}
          className={cx('flex items-center gap-1.5', i === current ? 'font-[650] text-strong' : 'text-faint')}
        >
          {i > 0 && <span aria-hidden="true">·</span>}
          <span className={i === current ? 'text-ok' : undefined}>{i + 1}</span>
          {name}
        </li>
      ))}
    </ol>
  );
}

/** First-run wizard: account → authenticator → recovery codes → recovery kit. State lives here, so a reload starts over. */
export function SetupPage() {
  const [step, setStep] = useState(0);
  const [start, setStart] = useState<SetupStartResponse | null>(null);
  const [codes, setCodes] = useState<string[]>([]);

  return (
    <AuthLayout>
      <StepIndicator current={step} />
      {step === 0 && (
        <AccountStep
          onDone={(res) => {
            setStart(res);
            setStep(1);
          }}
        />
      )}
      {step === 1 && start && (
        <AuthenticatorStep
          start={start}
          onDone={(recoveryCodes) => {
            setCodes(recoveryCodes);
            setStep(2);
          }}
        />
      )}
      {step === 2 && <RecoveryCodesStep codes={codes} onDone={() => setStep(3)} />}
      {step === 3 && <RecoveryKitStep />}
    </AuthLayout>
  );
}
