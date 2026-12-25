import argon2 from 'argon2';

export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;
export const MAX_EMAIL_LENGTH = 254;

/** How an email is stored and compared: no spaces around it, and no difference between capitals and small letters. */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** Only its shape: nothing is ever sent to it. */
export function validateEmail(email: string): string | null {
  return email.length <= MAX_EMAIL_LENGTH && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)
    ? null
    : 'Enter an email address, such as you@example.com.';
}

export function validateNewPassword(pw: string): string | null {
  const length = [...pw].length; // code points, not UTF-16 units
  if (length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  return null;
}

export function hashPassword(pw: string): Promise<string> {
  return argon2.hash(pw, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, pw: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, pw);
  } catch {
    return false; // malformed hash
  }
}
