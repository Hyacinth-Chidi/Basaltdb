import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, type ButtonVariant } from './Button';
import { toast } from './toast';

interface CopyButtonProps {
  text?: string;
  /** Resolves the text at click time (e.g. after an audited password reveal); used instead of `text`. */
  getText?: () => Promise<string>;
  label?: string;
  variant?: ButtonVariant;
}

export function CopyButton({ text, getText, label = 'Copy', variant = 'ghost' }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(getText ? await getText() : (text ?? ''));
      setCopied(true);
      toast('Copied');
    } catch {
      toast("Couldn't copy. Select the text and copy it by hand.");
    }
  }

  return (
    <Button variant={variant} size="sm" onClick={() => void copy()}>
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {label}
    </Button>
  );
}
