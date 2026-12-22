import { httpFailure } from './http-failure.js';

describe('httpFailure', () => {
  it.each([
    [403, 'blocked', 'auth'],
    [400, 'our_fault', 'http'],
    [401, 'our_fault', 'auth'],
    [422, 'our_fault', 'http'],
    [408, 'transient', 'http'],
    [429, 'transient', 'http'],
    [500, 'transient', 'http'],
    [503, 'transient', 'http'],
    [599, 'transient', 'http'],
    [302, 'bad_content', 'http'],
    [404, 'bad_content', 'http'],
    [402, 'bad_content', 'http'],
    [407, 'bad_content', 'http'],
    [409, 'bad_content', 'http'],
    [421, 'bad_content', 'http'],
    [423, 'bad_content', 'http'],
    [428, 'bad_content', 'http'],
    [430, 'bad_content', 'http'],
    [499, 'bad_content', 'http'],
    [600, 'bad_content', 'http'],
  ] as const)('classifies %i as %s', (httpStatus, errorClass, reason) => {
    expect(httpFailure(httpStatus)).toEqual({
      status: 'failed',
      errorClass,
      reason,
      httpStatus,
    });
  });
});
