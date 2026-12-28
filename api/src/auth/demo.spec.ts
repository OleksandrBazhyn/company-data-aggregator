import { jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import { DEMO_SIGN_INS_PER_HOUR, DemoCapGuard } from './demo.js';

describe('DemoCapGuard', () => {
  const setHeader = jest.fn();
  const context = {
    switchToHttp: () => ({ getResponse: () => ({ setHeader }) }),
  } as unknown as ExecutionContext;

  afterEach(() => jest.restoreAllMocks());

  it('lets the cap through in each hour', () => {
    let time = 1_000_000;
    jest.spyOn(performance, 'now').mockImplementation(() => time);
    const guard = new DemoCapGuard();
    const fill = () => {
      for (let i = 0; i < DEMO_SIGN_INS_PER_HOUR; i += 1) {
        expect(guard.canActivate(context)).toBe(true);
      }
    };

    fill();
    time += 60_000;
    expect(() => guard.canActivate(context)).toThrow('Too Many Requests');
    expect(setHeader).toHaveBeenLastCalledWith('Retry-After', 3540);

    time += 3_540_000;
    fill();
    expect(() => guard.canActivate(context)).toThrow('Too Many Requests');
  });
});
