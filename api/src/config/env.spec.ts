import { parseEnv } from './env.js';

const base = { DATABASE_URL: 'postgresql://user:p%40ss@localhost:5432/db' };

describe('parseEnv', () => {
  it('uses defaults when optional variables are missing', () => {
    expect(parseEnv(base)).toEqual({
      NODE_ENV: 'production',
      PORT: 3000,
      DATABASE_URL: base.DATABASE_URL,
      LOG_LEVEL: 'info',
      PROVIDERS: ['mock'],
      MOCK_FAULT: 'none',
      BREAKER_FAILURES: 5,
      BREAKER_PAUSE_SEC: 60,
      RECOVERY_SUCCESSES: 3,
      RECOVERY_QUIET_SEC: 300,
      DEGRADED_PARTIALS: 3,
      REQUEST_DEADLINE_MS: 10_000,
    });
  });

  it('coerces PORT from string to number', () => {
    expect(parseEnv({ ...base, PORT: '4000' }).PORT).toBe(4000);
  });

  it('accepts NODE_ENV=test', () => {
    expect(parseEnv({ ...base, NODE_ENV: 'test' }).NODE_ENV).toBe('test');
  });

  it('drops unknown variables', () => {
    expect(
      parseEnv({ ...base, PATH: '/usr/bin', SECRET: 'x' }),
    ).not.toHaveProperty('SECRET');
  });

  it('returns a frozen object', () => {
    expect(Object.isFrozen(parseEnv(base))).toBe(true);
  });

  it('throws on invalid NODE_ENV and names the variable', () => {
    expect(() => parseEnv({ ...base, NODE_ENV: 'invalid' })).toThrow(
      /NODE_ENV/,
    );
  });

  it.each(['abc', '-1', '3.5', '0', '65536'])(
    'throws on invalid PORT %p',
    (port) => {
      expect(() => parseEnv({ ...base, PORT: port })).toThrow(/PORT/);
    },
  );

  it('does not leak the rejected value into the error message', () => {
    let error: Error | undefined;
    try {
      parseEnv({ ...base, NODE_ENV: 'super-secret-value' });
    } catch (e) {
      error = e as Error;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain('NODE_ENV');
    expect(error?.message).not.toContain('super-secret-value');
  });

  it('rejects an unknown LOG_LEVEL', () => {
    expect(() => parseEnv({ ...base, LOG_LEVEL: 'verbose' })).toThrow(
      /LOG_LEVEL/,
    );
  });

  describe.each([
    'BREAKER_FAILURES',
    'BREAKER_PAUSE_SEC',
    'RECOVERY_SUCCESSES',
    'RECOVERY_QUIET_SEC',
    'DEGRADED_PARTIALS',
  ] as const)('%s', (name) => {
    it('is read as a number', () => {
      expect(parseEnv({ ...base, [name]: '3' })[name]).toBe(3);
    });

    it.each(['', 'abc', '0', '-1', '1.5'])('rejects %p', (value) => {
      expect(() => parseEnv({ ...base, [name]: value })).toThrow(name);
    });
  });

  describe('REQUEST_DEADLINE_MS', () => {
    it('is read as a number', () => {
      expect(
        parseEnv({ ...base, REQUEST_DEADLINE_MS: '300' }).REQUEST_DEADLINE_MS,
      ).toBe(300);
    });

    it.each(['', 'abc', '0', '-1', '1.5', '600001'])('rejects %p', (value) => {
      expect(() => parseEnv({ ...base, REQUEST_DEADLINE_MS: value })).toThrow(
        /REQUEST_DEADLINE_MS/,
      );
    });
  });

  describe('DATABASE_URL', () => {
    it('is required and named in the error when missing', () => {
      expect(() => parseEnv({})).toThrow(/DATABASE_URL/);
    });

    it('rejects an empty string', () => {
      expect(() => parseEnv({ DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
    });

    it.each([
      'postgresql://u:p@localhost:5432/db',
      'postgres://u:p@db:5432/db?schema=public',
    ])('accepts %p', (url) => {
      expect(parseEnv({ DATABASE_URL: url }).DATABASE_URL).toBe(url);
    });

    it.each([
      'prisma+postgres://localhost:51213/?api_key=abc',
      'mysql://u:p@localhost:3306/db',
      'file:./dev.db',
      'localhost:5432',
    ])('rejects %p', (url) => {
      expect(() => parseEnv({ DATABASE_URL: url })).toThrow(/DATABASE_URL/);
    });

    it('does not leak the password of a rejected URL', () => {
      let error: Error | undefined;
      try {
        parseEnv({ DATABASE_URL: 'mysql://user:hunter2@localhost/db' });
      } catch (e) {
        error = e as Error;
      }

      expect(error?.message).toContain('DATABASE_URL');
      expect(error?.message).not.toContain('hunter2');
    });
  });

  describe('PROVIDERS', () => {
    it('splits a comma-separated list and trims the names', () => {
      const env = parseEnv({ ...base, PROVIDERS: 'mock, open-registry,' });

      expect(env.PROVIDERS).toEqual(['mock', 'open-registry']);
    });

    it.each(['', ' , '])('rejects an empty list %p', (value) => {
      expect(() => parseEnv({ ...base, PROVIDERS: value })).toThrow(
        /PROVIDERS/,
      );
    });
  });
});
