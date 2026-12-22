import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { projectView } from './project-view';

describe('projectView', () => {
  const data = { name: 'shop' };
  it('shows the page while there is data, even if a background refetch failed', () => {
    // An open dialog (e.g. a just-reset password) must survive a failed refetch on window focus.
    expect(projectView({ data, error: new ApiError(502, 'http_error', 'Bad Gateway'), isPending: false })).toBe('page');
    expect(projectView({ data, error: new TypeError('Failed to fetch'), isPending: false })).toBe('page');
    expect(projectView({ data, error: null, isPending: false })).toBe('page');
  });
  it('shows the error when there is no data to show', () => {
    expect(projectView({ data: undefined, error: new ApiError(502, 'http_error', 'Bad Gateway'), isPending: false })).toBe('error');
  });
  it('shows not found for a 404, with or without older data', () => {
    expect(projectView({ data: undefined, error: new ApiError(404, 'not_found', 'No such project.'), isPending: false })).toBe('not-found');
    expect(projectView({ data, error: new ApiError(404, 'not_found', 'No such project.'), isPending: false })).toBe('not-found');
  });
  it('shows loading before the first answer', () => {
    expect(projectView({ data: undefined, error: null, isPending: true })).toBe('loading');
  });
});
