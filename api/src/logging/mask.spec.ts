import { maskLine, maskText } from './mask.js';

// Every value here is invented.
describe('maskText', () => {
  it.each([
    ['tax number', 'code 1234567890 rejected', '1234567890'],
    ['tax number in a path', '/companies/1234567890', '1234567890'],
    ['12-digit number', 'ipn=123456789012', '123456789012'],
    ['email', 'from Test.User+tag@mail.example.com', 'mail.example'],
    ['Cyrillic email', 'лист на тест@приклад.укр', 'приклад'],
    ['percent-encoded email', '/s?q=test%40example.com', 'example.com'],
    ['twice-encoded email', '/s?q=test%2540example.com', 'example.com'],
    ['percent-encoded digits', '/c/%31%32%33%34%35%36%37%38%39%30', '%39'],
    ['encoded phone', '/s?p=%2B38%20%28050%29%20123-45-67', '123-45-67'],
    ['form-encoded phone', '/s?p=050+123+45+67', '123+45'],
  ])('hides a %s', (_, text, forbidden) => {
    const masked = maskText(text);

    expect(masked).not.toContain(forbidden);
    expect(masked).toContain('***');
  });

  it.each([
    '+380501234567',
    '+38 (050) 123-45-67',
    '+38(050)1234567',
    '380 50 123 45 67',
    '050 123 45 67',
    '050-123-45-67',
    '050.123.45.67',
    '(050) 123-45-67',
    '+38\u00a0050\u2011123\u201345\u201467',
    '+1 (555) 010-99-88',
  ])('hides the phone %s', (phone) => {
    expect(maskText(`call ${phone} now`)).not.toMatch(/\d{2}/);
  });

  it.each([
    ['postgresql://user:hunter2@localhost:5432/db', 'hunter2'],
    ['postgres://user:p%40ss%2Fword@db/db', 'word'],
    ['redis://:hunter2@cache:6379', 'hunter2'],
    ['amqp://user:hun@ter2@host', 'ter2'],
    ['/login?user=a&password=hunter2&x=1', 'hunter2'],
    ['/cb?access_token=abc123def', 'abc123def'],
    ['/s?apiKey=abc123def', 'abc123def'],
    ['password="correct horse"', 'horse'],
    ["{ client_secret: 'abc123def' }", 'abc123def'],
    ['body was {"token":"abc123def"}', 'abc123def'],
    ['x-api-key: abc123def', 'abc123def'],
    ['Authorization: Bearer abc.def-ghi', 'def-ghi'],
    ['sent Basic dXNlcjpodW50ZXIy', 'dXNlcjpodW50ZXIy'],
    ['cookie: a=first; session=second', 'second'],
    ['jwt eyJhbGciOiJ.eyJzdWIiOiI.c2lnbmF0dXJl here', 'c2lnbmF0dXJl'],
  ])('hides the secret in %s', (text, secret) => {
    expect(maskText(text)).not.toContain(secret);
  });

  // Only allow-listed query parameters keep their value, whatever the name.
  it.each([
    'pass',
    'key',
    'sessionid',
    'sig',
    'signature',
    'auth',
    'code',
    'anything',
    'password[]',
    'password%5B0%5D',
    'token[access]',
    'password.value',
  ])('hides the value of the query parameter %s', (name) => {
    const masked = maskText(`GET /x?a=1&${name}=Zebra&refresh=true`);

    expect(masked).not.toContain('Zebra');
    expect(masked).toContain('&refresh=true');
  });

  it.each([
    '/nowhere,?key=Zebra',
    '/a/(x)?code=Zebra',
    'Cannot GET /a/!?sig=Zebra',
  ])('hides the query in %s', (text) => {
    expect(maskText(text)).not.toContain('Zebra');
  });

  it.each([
    "postgres://u:pa'Zebra@db",
    'postgres://u:pa"Zebra@db',
    'postgresql://user:pa/Zebra@db/x',
    'postgresql://user:pa Zebra@db:5432/x',
    'redis://:pa@ss/Zebra@cache:6379',
    'connect to postgres://u:12/Zebra@[::1]:5432 failed',
  ])('hides the password in %s', (text) => {
    expect(maskText(text)).not.toContain('Zebra');
  });

  it.each([
    'http://host/path then a@b',
    'http://localhost:3000/node_modules/@nestjs/core',
    'GET http://host:8080 as a@b',
    'file:///app/node_modules/@nestjs/core/index.js:120:15',
    'at Object.<anonymous> (file:///x/node_modules/@nestjs/a.js:1:1) a@b',
  ])('leaves a URL without credentials as it is: %s', (text) => {
    expect(maskText(text)).toBe(text);
  });

  it.each([
    'tax number: 12345 67890',
    'Tax ID 12345 67890',
    'РНОКПП 12345 67890',
    'ІПН: 12345 67890',
    'іпн №12345 67890',
    'phone number: 50 123 45 67',
    'податковий номер 12345 67890',
    'телефон: 50 123 45 67',
    'тел. 50-123-45-67',
  ])('hides the labelled number in %s', (text) => {
    expect(maskText(text)).not.toMatch(/\d{2}/);
  });

  it.each([
    'company 00123456 2026',
    '00123456 00765432',
    'codes 38001234 2026',
    '(00123456) 200',
  ])('keeps the company code in %s', (text) => {
    expect(maskText(text)).toBe(text);
  });

  it('hides a query parameter without a value', () => {
    expect(maskText('/x?Zebra')).toBe('/x?***');
  });

  it.each([
    'sessionId=Zebra',
    'session: Zebra',
    'Session ID: Zebra',
    'PHPSESSID=Zebra',
    'JSESSIONID=Zebra',
    'sess_id=Zebra',
    'pass=Zebra',
    'userPass: Zebra',
    'privateKey: Zebra',
    'private_key=Zebra',
    'signature=Zebra',
    'sig=Zebra',
    'password[0]=Zebra',
    'token[access]=Zebra',
    'password.value=Zebra',
    'password=abc,Zebra',
    'password="abc\\"Zebra"',
    "password: 'abc\\'Zebra'",
    'secret: { value: "Zebra" }',
    '{\\"token\\":\\"Zebra\\"}',
    '{\\"password\\":\\"ab\\\\\\"Zebra\\"}',
    'Key (password)=(Zebra) already exists.',
    'Key (name)=(Zebra (old)) already exists.',
  ])('hides the value in %s', (text) => {
    expect(maskText(text)).not.toContain('Zebra');
  });

  it.each([
    'phone: 501234567',
    'phone: 50 123 45 67',
    'tel=50-123-45-67',
    'ipn: 12345 67890',
    'inn=12345.67890',
    'taxId: 12 34 56 78 90',
  ])('hides a number named as personal in %s', (text) => {
    expect(maskText(text)).not.toMatch(/\d{2}/);
  });

  it.each([
    '050_123_45_67',
    '050/123/45/67',
    '+38/050/123/45/67',
    '12345_67890',
    '12345/67890',
  ])('hides %s', (number) => {
    expect(maskText(`got ${number} here`)).not.toMatch(/\d{3}/);
  });

  it('hides an email with an apostrophe', () => {
    expect(maskText("to o'neil@example.com")).not.toContain('neil');
  });

  it.each([
    'passed: 12',
    'bypass=true',
    'monkey: banana',
    'compass: north',
    'sigterm: received',
    'design: flat',
    'sessionCount: 3',
    'telemetry: on',
    'inner: value',
    'code: ECONNREFUSED',
    'at /app/dist/auth/token.service.js:12:5',
    'due 22.12.2026',
    'period 01.01.2026-31.12.2026',
    'period 01.01.2026 - 31.12.2026',
    '01/01/2026 - 31/12/2026',
    '2026-01-01/2027-01-01',
    '/companies/12345678/1',
    'what? nothing',
  ])('leaves %s as it is', (text) => {
    expect(maskText(text)).toBe(text);
  });

  it.each([
    'Company 12345678 not found',
    '/companies/00000001?refresh=true',
    '/companies/00000001?stale=false',
    'status 200 after 1532 ms',
    'expires 2026-12-22T10:15:30.000Z',
    'valid from 2026-01-01 to 2027-01-01',
    'at file:///app/node_modules/@nestjs/core/index.js:120:15',
    'pino@10.4.0',
    'connect ECONNREFUSED 127.0.0.1:5432',
    'id 0f8fad5b-d9cb-469f-a165-708677289501',
    'Unexpected token in JSON',
    'discount 50%',
  ])('leaves %s as it is', (text) => {
    expect(maskText(text)).toBe(text);
  });

  // A request URL is attacker-controlled and as long as the header limit.
  it.each(['a.', 'a-', 'eyJ-', 'token'])(
    'does not backtrack on a long run of %s',
    (unit) => {
      const text = unit.repeat(20_000);

      expect(maskText(text)).toBe(text);
    },
    1000,
  );

  it('stays the same when applied twice', () => {
    const once = maskText('password: x, https://a:b@host, +380501234567');

    expect(maskText(once)).toBe(once);
  });
});

describe('maskLine', () => {
  const mask = (record: object) =>
    JSON.parse(maskLine(`${JSON.stringify(record)}\n`)) as object;

  it('keeps the fields the logger itself writes', () => {
    const record = {
      level: 30,
      time: 1_766_400_000_000,
      pid: 12345,
      reqId: '00000000-0000-4000-8000-123456789012',
      responseTime: 17,
      msg: 'ok',
    };

    expect(mask(record)).toEqual(record);
  });

  it('masks numbers, nested values and object keys', () => {
    expect(
      mask({
        code: 1234567890,
        phone: 380501234567,
        edrpou: 12345678,
        nested: [{ deeper: { note: 'tax 1234567890' } }],
        byCode: { '1234567890': 'found' },
      }),
    ).toEqual({
      code: '***',
      phone: '***',
      edrpou: 12345678,
      nested: [{ deeper: { note: 'tax ***' } }],
      byCode: { '***': 'found' },
    });
  });

  it('masks fields by their name', () => {
    expect(
      mask({
        session: 'a',
        sessionId: 'b',
        privateKey: 'c',
        'password[0]': 'd',
        'token.value': 'e',
        phone: '50 123 45 67',
        taxId: 'f',
        passed: 3,
        monkey: 'banana',
      }),
    ).toEqual({
      session: '***',
      sessionId: '***',
      privateKey: '***',
      'password[0]': '***',
      'token.value': '***',
      phone: '***',
      taxId: '***',
      passed: 3,
      monkey: 'banana',
    });
  });

  it('masks everything after the first ? of a url field', () => {
    expect(mask({ req: { url: '/a, ?Zebra&key=x y&refresh=true' } })).toEqual({
      req: { url: '/a, ?***&key=***&refresh=true' },
    });
  });

  it('masks fields with compound and Cyrillic names', () => {
    expect(
      mask({ tax_number: 'a', phoneNumber: 'b', РНОКПП: 'c', ІПН: 'd' }),
    ).toEqual({
      tax_number: '***',
      phoneNumber: '***',
      РНОКПП: '***',
      ІПН: '***',
    });
  });

  it('hides the whole value of a secret field, whatever its type', () => {
    expect(
      mask({
        password: 'a b',
        Token: 42,
        clientSecret: { value: 'x' },
        'x-api-key': ['y'],
        headers: { authorization: 'z', cookie: 'a=1' },
        secret: null,
      }),
    ).toEqual({
      password: '***',
      Token: '***',
      clientSecret: '***',
      'x-api-key': '***',
      headers: { authorization: '***', cookie: '***' },
      secret: null,
    });
  });

  it('ends with a newline and replaces what it cannot parse', () => {
    expect(maskLine('{"msg":"ok"}\n').endsWith('\n')).toBe(true);
    expect(maskLine('password=hunter2 {')).not.toContain('hunter2');
  });
});
