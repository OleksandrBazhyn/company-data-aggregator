import { parseEnv } from './env.js';

const base = { DATABASE_URL: 'postgresql://user:p%40ss@localhost:5432/db' };

describe('parseEnv', () => {
  it('uses defaults when optional variables are missing', () => {
    expect(parseEnv(base)).toEqual({
      NODE_ENV: 'production',
      PORT: 3000,
      DATABASE_URL: base.DATABASE_URL,
      LOG_LEVEL: 'info',
      PROVIDERS: ['mock', 'mock-requests', 'mock-fallback', 'mock-partner'],
      REPORTING_MODULES: ['reports'],
      MOCK_PARTNER_FAULT: 'none',
      PLUGINS: [],
      AUTH_DISABLED: false,
      AUTH_DEMO_LOGIN: false,
      RATE_LIMIT: 120,
      RATE_LIMIT_WINDOW_SEC: 60,
      CORS_ORIGINS: [],
      MOCK_FAULT: 'none',
      MOCK_REQUESTS_FAULT: 'none',
      MOCK_FALLBACK_FAULT: 'none',
      BREAKER_FAILURES: 5,
      BREAKER_PAUSE_SEC: 60,
      RECOVERY_SUCCESSES: 3,
      RECOVERY_QUIET_SEC: 300,
      DEGRADED_PARTIALS: 3,
      REQUEST_DEADLINE_MS: 10_000,
      ENRICHMENT_MAX_AGE_DAYS: 30,
      ALERT_REMINDER_MIN: 60,
      PROBE_INTERVAL_MIN: 60,
    });
  });

  it.each([
    [undefined, ['reports']],
    ['', ['reports']],
    ['a, b,', ['a', 'b']],
  ])('reads REPORTING_MODULES "%s"', (value, expected) => {
    const env = parseEnv({ ...base, REPORTING_MODULES: value });

    expect(env.REPORTING_MODULES).toEqual(expected);
  });

  it('rejects REPORTING_MODULES without a name', () => {
    expect(() => parseEnv({ ...base, REPORTING_MODULES: ' , ' })).toThrow(
      /REPORTING_MODULES/,
    );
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

  describe('alert webhook', () => {
    const url = 'https://receiver.example/hook';
    const secret = 'sixteen-chars-ok';

    it('is off without an address, also an empty one', () => {
      const env = parseEnv({
        ...base,
        ALERT_WEBHOOK_URL: '',
        ALERT_WEBHOOK_SECRET: '',
      });

      expect(env.ALERT_WEBHOOK_URL).toBeUndefined();
      expect(env.ALERT_WEBHOOK_SECRET).toBeUndefined();
    });

    it.each([url, 'http://127.0.0.1:8080/hook?a=b@c'])('takes %p', (value) => {
      expect(
        parseEnv({
          ...base,
          ALERT_WEBHOOK_URL: value,
          ALERT_WEBHOOK_SECRET: secret,
        }).ALERT_WEBHOOK_URL,
      ).toBe(value);
    });

    it.each([
      'ftp://receiver.example',
      'receiver.example/hook',
      'https://user:hunter2@receiver.example',
      'https:user:hunter2@receiver.example',
      'https://:hunter2@receiver.example',
      'https:////user:hunter2@receiver.example',
    ])('rejects %p without repeating it', (value) => {
      const parse = () =>
        parseEnv({
          ...base,
          ALERT_WEBHOOK_URL: value,
          ALERT_WEBHOOK_SECRET: secret,
        });

      expect(parse).toThrow('ALERT_WEBHOOK_URL');
      expect(parse).not.toThrow('receiver.example');
    });

    it.each([undefined, '', 'short'])(
      'rejects the secret %p with an address',
      (value) => {
        expect(() =>
          parseEnv({
            ...base,
            ALERT_WEBHOOK_URL: url,
            ALERT_WEBHOOK_SECRET: value,
          }),
        ).toThrow('ALERT_WEBHOOK_SECRET');
      },
    );

    it('reads the reminder interval in minutes', () => {
      expect(
        parseEnv({ ...base, ALERT_REMINDER_MIN: '5' }).ALERT_REMINDER_MIN,
      ).toBe(5);
    });

    it.each(['', '0', '1.5', '10081'])(
      'rejects ALERT_REMINDER_MIN %p',
      (value) => {
        expect(() => parseEnv({ ...base, ALERT_REMINDER_MIN: value })).toThrow(
          'ALERT_REMINDER_MIN',
        );
      },
    );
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

  describe('ENRICHMENT_MAX_AGE_DAYS', () => {
    it('is 30 by default', () => {
      expect(parseEnv(base).ENRICHMENT_MAX_AGE_DAYS).toBe(30);
    });

    it('is read as a number', () => {
      expect(
        parseEnv({ ...base, ENRICHMENT_MAX_AGE_DAYS: '7' })
          .ENRICHMENT_MAX_AGE_DAYS,
      ).toBe(7);
    });

    it.each(['', 'abc', '0', '-1', '1.5', '366'])('rejects %p', (value) => {
      expect(() =>
        parseEnv({ ...base, ENRICHMENT_MAX_AGE_DAYS: value }),
      ).toThrow(/ENRICHMENT_MAX_AGE_DAYS/);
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

  describe('PLUGINS', () => {
    it('splits a comma-separated list and trims the modules', () => {
      const env = parseEnv({ ...base, PLUGINS: './a.mjs, @example/b,' });

      expect(env.PLUGINS).toEqual(['./a.mjs', '@example/b']);
    });
  });

  describe('probes and heartbeat', () => {
    it('are off when not set, also when empty', () => {
      for (const env of [
        parseEnv(base),
        parseEnv({ ...base, PROBE_CODE: '', HEARTBEAT_URL: '' }),
      ]) {
        expect(env.PROBE_CODE).toBeUndefined();
        expect(env.HEARTBEAT_URL).toBeUndefined();
        expect(env.PROBE_INTERVAL_MIN).toBe(60);
      }
    });

    it.each(['12345678', '0012345678'])('takes the probe code %p', (value) => {
      expect(parseEnv({ ...base, PROBE_CODE: value }).PROBE_CODE).toBe(value);
    });

    it.each(['1234567', '123456789', 'abcdefgh', ' 12345678'])(
      'rejects the probe code %p without repeating it',
      (value) => {
        const parse = () => parseEnv({ ...base, PROBE_CODE: value });

        expect(parse).toThrow('PROBE_CODE');
        expect(parse).not.toThrow(value);
      },
    );

    it.each(['', '0', '1.5', '10081'])(
      'rejects PROBE_INTERVAL_MIN %p',
      (value) => {
        expect(() => parseEnv({ ...base, PROBE_INTERVAL_MIN: value })).toThrow(
          'PROBE_INTERVAL_MIN',
        );
      },
    );

    it('takes an address for the heartbeat', () => {
      const url = 'https://monitor.example/ping/abc';

      expect(parseEnv({ ...base, HEARTBEAT_URL: url }).HEARTBEAT_URL).toBe(url);
    });

    it.each([
      'ftp://monitor.example',
      'monitor.example/ping',
      'https://user:hunter2@monitor.example',
    ])('rejects HEARTBEAT_URL %p without repeating it', (value) => {
      const parse = () => parseEnv({ ...base, HEARTBEAT_URL: value });

      expect(parse).toThrow('HEARTBEAT_URL');
      expect(parse).not.toThrow('monitor.example');
    });
  });

  describe('authentication', () => {
    const demo = { ...base, NODE_ENV: 'development', AUTH_DISABLED: 'true' };

    it.each([
      ['JWT_SECRET', 32],
      ['METRICS_TOKEN', 16],
    ])('refuses a short %s without showing it', (name, length) => {
      const short = 'q'.repeat(length - 1);

      expect(() => parseEnv({ ...base, [name]: short })).toThrow(name);
      expect(() => parseEnv({ ...base, [name]: short })).not.toThrow(short);
      expect(() => parseEnv({ ...base, [name]: `${short}q` })).not.toThrow();
    });

    it('refuses one value for both secrets without showing it', () => {
      const secret = 'q'.repeat(32);
      const parse = () =>
        parseEnv({ ...base, JWT_SECRET: secret, METRICS_TOKEN: secret });

      expect(parse).toThrow(/METRICS_TOKEN: must differ from JWT_SECRET/);
      expect(parse).not.toThrow(secret);
    });

    it.each([' ', '\t', '\n'])(
      'refuses a METRICS_TOKEN with whitespace %j',
      (space) => {
        const token = `invented-metrics${space}token`;

        expect(() => parseEnv({ ...base, METRICS_TOKEN: token })).toThrow(
          /METRICS_TOKEN/,
        );
        expect(() => parseEnv({ ...base, METRICS_TOKEN: token })).not.toThrow(
          /invented/,
        );
      },
    );

    it('takes an empty secret as not set', () => {
      expect(
        parseEnv({ ...base, JWT_SECRET: '', AUTH_DISABLED: '' }),
      ).toMatchObject({ JWT_SECRET: undefined, AUTH_DISABLED: false });
    });

    it('lets authentication be disabled for a demo on the mocks', () => {
      expect(parseEnv(demo).AUTH_DISABLED).toBe(true);
    });

    it.each([
      ['in production', { NODE_ENV: 'production' }],
      ['with NODE_ENV not set', { NODE_ENV: undefined }],
      ['with a plugin', { PLUGINS: './plugins/a.mjs' }],
    ])('does not start with authentication disabled %s', (_, changes) => {
      expect(() => parseEnv({ ...demo, ...changes })).toThrow(/AUTH_DISABLED/);
    });

    it('takes only true or false for AUTH_DISABLED', () => {
      expect(() => parseEnv({ ...demo, AUTH_DISABLED: 'yes' })).toThrow(
        /AUTH_DISABLED/,
      );
    });
  });

  describe('rate limit', () => {
    it.each(['RATE_LIMIT', 'RATE_LIMIT_WINDOW_SEC'] as const)(
      'reads %s as a positive integer',
      (name) => {
        expect(parseEnv({ ...base, [name]: '7' })[name]).toBe(7);
        for (const value of ['', 'abc', '0', '-1', '1.5']) {
          expect(() => parseEnv({ ...base, [name]: value })).toThrow(name);
        }
      },
    );
  });

  describe('TRUST_PROXY', () => {
    const trust = (value: string) =>
      parseEnv({ ...base, TRUST_PROXY: value }).TRUST_PROXY;

    it('trusts nobody when not set, also when empty', () => {
      expect(parseEnv(base).TRUST_PROXY).toBeUndefined();
      expect(trust('')).toBeUndefined();
    });

    it('takes a number of hops', () => {
      expect(trust('2')).toBe(2);
    });

    it('takes addresses, subnets and their names', () => {
      expect(trust('loopback, 10.0.0.5,172.16.0.0/12,fd00::/8')).toEqual([
        'loopback',
        '10.0.0.5',
        '172.16.0.0/12',
        'fd00::/8',
      ]);
    });

    // These would trust any client, or are not addresses Express takes.
    it.each([
      'true',
      '*',
      '0',
      '10',
      '0.0.0.0/0',
      '::/0',
      '10.0.0.0/33',
      'proxy.example.test',
      '10.0.0.1/8/8',
      ',',
      // Valid to Node, refused by Express when the application starts.
      '::1.2.3.4',
      '64:ff9b::1.2.3.4/96',
    ])('rejects %p without repeating it', (value) => {
      const parse = () => trust(value);

      expect(parse).toThrow('TRUST_PROXY');
      expect(parse).not.toThrow('example');
    });
  });

  describe('CORS_ORIGINS', () => {
    const origins = (value: string) =>
      parseEnv({ ...base, CORS_ORIGINS: value }).CORS_ORIGINS;

    it('is an empty list when not set, also when empty', () => {
      expect(parseEnv(base).CORS_ORIGINS).toEqual([]);
      expect(origins('')).toEqual([]);
    });

    it('takes a list of origins', () => {
      expect(
        origins('https://web.example.test, http://localhost:5173,'),
      ).toEqual(['https://web.example.test', 'http://localhost:5173']);
    });

    it.each([
      '*',
      'null',
      'web.example.test',
      'https://*.example.test',
      'https://web.example.test/',
      'https://web.example.test/app',
      'https://WEB.example.test',
      'https://web.example.test:443',
      'https://user:hunter2@web.example.test',
      'ftp://web.example.test',
    ])('rejects %p', (value) => {
      const parse = () => origins(`http://localhost:5173,${value}`);

      expect(parse).toThrow('CORS_ORIGINS');
      expect(parse).not.toThrow('hunter2');
    });
  });

  describe('Google sign-in', () => {
    const google = {
      GOOGLE_CLIENT_ID: 'invented-client.apps.googleusercontent.com',
      GOOGLE_ALLOWED_DOMAIN: 'Org.Example',
    };

    it('is off without both variables, also empty ones', () => {
      for (const env of [
        parseEnv(base),
        parseEnv({
          ...base,
          GOOGLE_CLIENT_ID: '',
          GOOGLE_ALLOWED_DOMAIN: '',
        }),
      ]) {
        expect(env.GOOGLE_CLIENT_ID).toBeUndefined();
        expect(env.GOOGLE_ALLOWED_DOMAIN).toBeUndefined();
      }
    });

    it('takes the domain in lower case', () => {
      expect(parseEnv({ ...base, ...google })).toMatchObject({
        GOOGLE_CLIENT_ID: google.GOOGLE_CLIENT_ID,
        GOOGLE_ALLOWED_DOMAIN: 'org.example',
      });
    });

    it.each(['GOOGLE_CLIENT_ID', 'GOOGLE_ALLOWED_DOMAIN'] as const)(
      'does not start with %s alone',
      (name) => {
        expect(() => parseEnv({ ...base, [name]: google[name] })).toThrow(
          /GOOGLE_/,
        );
      },
    );

    it.each([
      '@org.example',
      'https://org.example',
      'org',
      'a.example,b.example',
      '*.org.example',
    ])('rejects the domain %p', (domain) => {
      expect(() =>
        parseEnv({ ...base, ...google, GOOGLE_ALLOWED_DOMAIN: domain }),
      ).toThrow('GOOGLE_ALLOWED_DOMAIN');
    });
  });

  describe('AUTH_DEMO_LOGIN', () => {
    const demo = { ...base, AUTH_DEMO_LOGIN: 'true' };

    it.each([
      [undefined, false],
      ['', false],
      ['false', false],
      ['true', true],
    ])('reads "%s"', (value, expected) => {
      const env = parseEnv({ ...base, AUTH_DEMO_LOGIN: value });

      expect(env.AUTH_DEMO_LOGIN).toBe(expected);
    });

    it('rejects another value', () => {
      expect(() => parseEnv({ ...base, AUTH_DEMO_LOGIN: 'yes' })).toThrow(
        'AUTH_DEMO_LOGIN',
      );
    });

    it('starts in production on some of the built-in mocks', () => {
      const env = parseEnv({
        ...demo,
        NODE_ENV: 'production',
        PROVIDERS: 'mock,mock-partner',
      });

      expect(env.AUTH_DEMO_LOGIN).toBe(true);
    });

    it.each<[string, Record<string, string>]>([
      ['a plugin', { PLUGINS: './plugins/source.mjs' }],
      ['a source which is not a mock', { PROVIDERS: 'mock,registry' }],
      [
        'authentication off',
        { NODE_ENV: 'development', AUTH_DISABLED: 'true' },
      ],
    ])('does not start with %s', (_, changes) => {
      expect(() => parseEnv({ ...demo, ...changes })).toThrow(
        /AUTH_DEMO_LOGIN: /,
      );
    });
  });
});
