import type { SetupStartResponse } from '@basalt/shared';
import { useState } from 'react';
import { AuthLayout } from '../components/shell/AuthLayout';
import { cx } from '../components/ui/cx';
import { AccountStep } from './setup/AccountStep';
import { AuthenticatorStep } from './setup/AuthenticatorStep';
import { RecoveryCodesStep } from './setup/RecoveryCodesStep';
import { RecoveryKitStep } from './setup/RecoveryKitStep';

type Step = 'Account' | 'Authenticator' | 'Recovery codes' | 'Recovery kit';

function StepIndicator({ steps, current }: { steps: Step[]; current: Step }) {
  return (
    <ol aria-label="Setup progress" className="flex items-center gap-1.5 border-b border-border px-5 py-3 text-xs">
      {steps.map((name, i) => (
        <li
          key={name}
          aria-current={name === current ? 'step' : undefined}
          className={cx('flex items-center gap-1.5', name === current ? 'font-[650] text-strong' : 'text-faint')}
        >
          {i > 0 && <span aria-hidden="true">·</span>}
          <span className={name === current ? 'text-ok' : undefined}>{i + 1}</span>
          {name}
        </li>
      ))}
    </ol>
  );
}

/**
 * First-run wizard: account → authenticator → recovery codes → recovery kit. Only the account is required: skipping the
 * authenticator also skips its recovery codes. State lives here, so a reload starts over.
 */
export function SetupPage() {
  const [step, setStep] = useState<Step>('Account');
  const [start, setStart] = useState<SetupStartResponse | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  // The recovery codes belong to the authenticator, so they join the steps once it is set up.
  const steps: Step[] = codes.length > 0 ? ['Account', 'Authenticator', 'Recovery codes', 'Recovery kit'] : ['Account', 'Authenticator', 'Recovery kit'];

  return (
    <AuthLayout>
      <StepIndicator steps={steps} current={step} />
      {step === 'Account' && (
        <AccountStep
          onDone={(res) => {
            setStart(res);
            setStep('Authenticator');
          }}
        />
      )}
      {step === 'Authenticator' && start && (
        <AuthenticatorStep
          start={start}
          onDone={(recoveryCodes) => {
            setCodes(recoveryCodes);
            setStep('Recovery codes');
          }}
          onSkip={() => setStep('Recovery kit')}
        />
      )}
      {step === 'Recovery codes' && <RecoveryCodesStep codes={codes} onDone={() => setStep('Recovery kit')} />}
      {step === 'Recovery kit' && <RecoveryKitStep />}
    </AuthLayout>
  );
}
