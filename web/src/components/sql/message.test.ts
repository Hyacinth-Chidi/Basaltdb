import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { messageOf, runFailure } from './message';

describe('runFailure', () => {
  const lost = /may or may not have been kept.*before you run it again/;

  it('says the outcome is unknown when a Read & write run got no answer', () => {
    expect(runFailure(new TypeError('Failed to fetch'), false)).toMatch(lost);
    // The proxy in front of Basalt answering for it, or a fault while the run was going.
    expect(runFailure(new ApiError(502, 'http_error', 'Bad Gateway'), false)).toMatch(lost);
    expect(runFailure(new ApiError(500, 'internal', 'Something went wrong'), false)).toMatch(lost);
  });

  it("passes on Basalt's own refusals: nothing ran", () => {
    expect(runFailure(new ApiError(409, 'too_many_runs', '3 queries are already running'), false)).toBe('3 queries are already running');
    expect(runFailure(new ApiError(503, 'shutting_down', 'Basalt is shutting down.'), false)).toBe('Basalt is shutting down.');
  });

  it('a read-only run changed nothing, so it can simply be tried again', () => {
    const e = new TypeError('Failed to fetch');
    expect(runFailure(e, true)).toBe(messageOf(e));
  });
});
