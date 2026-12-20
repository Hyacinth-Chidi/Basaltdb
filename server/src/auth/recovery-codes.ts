import { randomInt } from 'node:crypto';
import { sha256Hex } from '../crypto/tokens.js';

export const RECOVERY_CODE_COUNT = 10;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function oneCode(): string {
  let s = '';
  for (let i = 0; i < 10; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) codes.add(oneCode());
  return [...codes];
}

export function normalizeRecoveryCode(input: string): string {
  const s = input.toLowerCase().replace(/[\s-]/g, '');
  return s.length > 5 ? `${s.slice(0, 5)}-${s.slice(5)}` : s;
}

export function hashRecoveryCode(code: string): string {
  return sha256Hex(normalizeRecoveryCode(code));
}
