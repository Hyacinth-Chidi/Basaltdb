import { describe, expect, it } from 'vitest';
import { LOAD_MORE_FALLBACK, auditLogView, loadMoreError } from './audit-log';

describe('auditLogView', () => {
  it('shows the first-page error only without data', () => {
    expect(auditLogView({ hasData: false, isError: true, entryCount: 0 })).toBe('error');
    expect(auditLogView({ hasData: false, isError: false, entryCount: 0 })).toBe('loading');
  });
  it('keeps the list when a later page failed', () => expect(auditLogView({ hasData: true, isError: true, entryCount: 5 })).toBe('list'));
  it('is empty with no entries', () => expect(auditLogView({ hasData: true, isError: false, entryCount: 0 })).toBe('empty'));
});

describe('loadMoreError', () => {
  it('uses the server message', () => expect(loadMoreError({ isFetchNextPageError: true, message: 'Boom' })).toBe('Boom'));
  it('falls back', () => expect(loadMoreError({ isFetchNextPageError: true, message: '' })).toBe(LOAD_MORE_FALLBACK));
  it('is null at the end of the list or without a failure', () => expect(loadMoreError({ isFetchNextPageError: false, message: 'x' })).toBeNull());
});
