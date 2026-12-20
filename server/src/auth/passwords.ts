import argon2 from 'argon2';

export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;
const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;

export function validateUsername(u: string): string | null {
  return USERNAME_RE.test(u)
    ? null
    : 'Username must be 3–32 characters: letters, digits, dot, underscore or dash.';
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
