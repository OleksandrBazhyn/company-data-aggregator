import {
  type CertificateRequest,
  enrichCertificates,
  readableRequests,
} from './enrich.js';
import type { Certificate } from './types.js';

const FULL = 'Тестенко Іван Петрович';

const cert = (overrides: Partial<Certificate> = {}): Certificate => ({
  serial: 'TEST-1',
  name: FULL,
  type: 'Підпис',
  crypt: 'SIGN',
  status: 'ACTIVE',
  startDate: '2026-06-10',
  endDate: '2027-06-10',
  ...overrides,
});

const request = (
  overrides: Partial<CertificateRequest> = {},
): CertificateRequest => ({
  person: FULL,
  submittedAt: '2026-06-01',
  email: 'signer@example.com',
  ...overrides,
});

const emailFor = (
  requests: CertificateRequest[],
  certificate: Certificate = cert(),
) => enrichCertificates([certificate], requests)[0]?.email;

describe('enrichCertificates', () => {
  describe('date', () => {
    // `adminReg` comes only from the matched request, so it shows what was matched.
    const adminFor = (
      requests: CertificateRequest[],
      certificate: Certificate = cert(),
    ) => enrichCertificates([certificate], requests)[0]?.adminReg;

    it.each([
      ['before the issue date', '2026-06-01', 'Admin'],
      ['on the issue date', '2026-06-10', 'Admin'],
      ['after the issue date', '2026-06-11', undefined],
      ['malformed', '01.06.2026', undefined],
    ])('request %s', (_, submittedAt, expected) => {
      expect(adminFor([request({ submittedAt, adminReg: 'Admin' })])).toBe(
        expected,
      );
    });

    it.each([undefined, '', '10.06.2026'])(
      'matches nothing to a certificate with start date %p',
      (startDate) => {
        expect(
          adminFor([request({ adminReg: 'Admin' })], cert({ startDate })),
        ).toBeUndefined();
      },
    );

    it.each(['old first', 'new first'])(
      'takes the latest request before the issue date, %s',
      (order) => {
        const requests = [
          request({ submittedAt: '2025-01-01', email: 'old@example.com' }),
          request({ submittedAt: '2026-06-05', email: 'new@example.com' }),
          request({ submittedAt: '2026-07-01', email: 'future@example.com' }),
        ];
        if (order === 'new first') requests.reverse();

        expect(emailFor(requests)).toBe('new@example.com');
      },
    );
  });

  describe('several keys of one filing', () => {
    const director = request({
      keyType: 'Директор',
      submittedTime: '10:00:00',
      phone: 'director-phone',
    });
    const accountant = request({
      keyType: 'Бухгалтер',
      submittedTime: '10:05:00',
      phone: 'accountant-phone',
    });

    it.each(['director first', 'accountant first'])(
      'matches by key type, %s',
      (order) => {
        const certs = [
          cert({ type: 'Директор' }),
          cert({ serial: 'TEST-2', type: 'Бухгалтер' }),
        ];
        if (order === 'accountant first') certs.reverse();

        const phones = Object.fromEntries(
          enrichCertificates(certs, [accountant, director]).map((c) => [
            c.type,
            c.phone,
          ]),
        );

        expect(phones).toEqual({
          Директор: 'director-phone',
          Бухгалтер: 'accountant-phone',
        });
      },
    );

    it('gives each key its own request, in filing order, when types are unknown', () => {
      const certs = [cert(), cert({ serial: 'TEST-2' })];
      const requests = [
        { ...accountant, keyType: undefined },
        { ...director, keyType: undefined },
      ];

      expect(enrichCertificates(certs, requests).map((c) => c.phone)).toEqual([
        'director-phone',
        'accountant-phone',
      ]);
    });

    it('gives two keys of the same type their own requests', () => {
      const certs = [
        cert({ type: 'Печатка' }),
        cert({ serial: 'TEST-2', type: 'Печатка' }),
      ];
      const requests = [
        request({ keyType: 'Печатка', submittedTime: '10:00', phone: 'one' }),
        request({ keyType: 'Печатка', submittedTime: '10:05', phone: 'two' }),
      ];

      expect(enrichCertificates(certs, requests).map((c) => c.phone)).toEqual([
        'one',
        'two',
      ]);
    });

    it('reuses the last request when there are more keys than requests', () => {
      const certs = [cert(), cert({ serial: 'TEST-2' })];

      expect(enrichCertificates(certs, [director]).map((c) => c.phone)).toEqual(
        ['director-phone', 'director-phone'],
      );
    });

    it('does not mix a seal filed under the company name with a person', () => {
      const company = 'ТОВ "Приклад"';
      const certs = [
        cert(),
        cert({ serial: 'TEST-2', name: company, type: 'Печатка' }),
      ];
      const seal = request({
        person: company,
        keyType: 'Печатка',
        phone: 'seal-phone',
      });

      expect(
        enrichCertificates(certs, [seal, director]).map((c) => c.phone),
      ).toEqual(['director-phone', 'seal-phone']);
    });
  });

  describe('contacts missing from the matched request', () => {
    it('come from the latest request of the person that has them', () => {
      const [result] = enrichCertificates(
        [cert()],
        [
          request({ submittedAt: '2024-01-01', phone: 'old-phone' }),
          request({ submittedAt: '2025-01-01', phone: 'newer-phone' }),
          request({ adminReg: 'Admin' }),
        ],
      );

      expect(result?.phone).toBe('newer-phone');
    });

    it('are filled in even if every request is newer, but the administrator is not', () => {
      const [result] = enrichCertificates(
        [cert()],
        [request({ submittedAt: '2026-08-01', adminReg: 'Admin' })],
      );

      expect(result?.email).toBe('signer@example.com');
      expect(result?.adminReg).toBeUndefined();
    });
  });

  // The caller lists live requests before stale ones.
  describe('requests filed at the same time', () => {
    const phones = (serials: string[], requests: CertificateRequest[]) =>
      enrichCertificates(
        serials.map((serial) => cert({ serial })),
        requests,
      ).map((c) => c.phone);

    it('gives the contact of the earlier in the list', () => {
      const matched = request({ adminReg: 'Admin' });
      const older = { submittedAt: '2025-01-01' };

      expect(
        phones(
          ['A'],
          [
            matched,
            request({ ...older, phone: 'first' }),
            request({ ...older, phone: 'second' }),
          ],
        ),
      ).toEqual(['first']);
    });

    it('matches in list order and reuses the earlier one', () => {
      expect(
        phones(
          ['A', 'B', 'C'],
          [request({ phone: 'first' }), request({ phone: 'second' })],
        ),
      ).toEqual(['first', 'second', 'first']);
    });
  });

  describe('person', () => {
    it.each([
      ['another case', 'ТЕСТЕНКО ІВАН ПЕТРОВИЧ'],
      ['extra spaces', '  Тестенко   Іван Петрович '],
      ['initials', 'ТЕСТЕНКО І.П.'],
      ['initials with a space', 'Тестенко І. П.'],
      ['a single initial', 'Тестенко І.'],
    ])('matches %s', (_, person) => {
      expect(emailFor([request({ person })])).toBe('signer@example.com');
    });

    it.each(["'", '’', 'ʼ', '`'])('matches the apostrophe %s', (apostrophe) => {
      const person = `Прим${apostrophe}яненко Іван Петрович`;

      expect(
        emailFor(
          [request({ person })],
          cert({ name: 'Прим’яненко Іван Петрович' }),
        ),
      ).toBe('signer@example.com');
    });

    it.each(['Інший Іван Петрович', 'Тестенко Ігор Петрович', 'ТЕСТЕНКО О.П.'])(
      'does not match %s',
      (person) => {
        expect(emailFor([request({ person })])).toBeUndefined();
      },
    );

    it('skips initials that fit two certificate holders', () => {
      const certs = [
        cert(),
        cert({ serial: 'TEST-2', name: 'Тестенко Ігор Павлович' }),
      ];

      const result = enrichCertificates(certs, [
        request({ person: 'ТЕСТЕНКО І.П.' }),
      ]);

      expect(result).toEqual(certs);
    });

    it('skips initials when the second person is known only from requests', () => {
      const requests = [
        request({ person: 'ТЕСТЕНКО І.П.' }),
        request({ person: 'Тестенко Ігор Павлович' }),
      ];

      expect(emailFor(requests)).toBeUndefined();
    });
  });

  describe('regressions', () => {
    it('does not take the tax number from another request of the same name', () => {
      const [result] = enrichCertificates(
        [cert()],
        [
          request({ submittedAt: '2024-01-01', ipn: 'namesake' }),
          request({ adminReg: 'Admin' }),
        ],
      );

      expect(result?.ipn).toBeUndefined();
    });

    it('takes the tax number from the matched request', () => {
      const [result] = enrichCertificates([cert()], [request({ ipn: 'own' })]);

      expect(result?.ipn).toBe('own');
    });

    it.each([[['director', 'other']], [['other', 'director']]])(
      'gives the same result for certificates ordered as %p',
      (order) => {
        const all: Record<string, Certificate> = {
          director: cert({ serial: 'director', type: 'Директор' }),
          other: cert({ serial: 'other', type: 'Інше' }),
        };
        const requests = [
          request({
            keyType: 'Директор',
            submittedTime: '10:00:00',
            phone: 'dir',
          }),
          request({
            keyType: 'Бухгалтер',
            submittedTime: '10:05:00',
            phone: 'acc',
          }),
        ];

        const phones = Object.fromEntries(
          enrichCertificates(
            order.map((key) => all[key]!),
            requests,
          ).map((c) => [c.serial, c.phone]),
        );

        expect(phones).toEqual({ director: 'dir', other: 'acc' });
      },
    );

    it('does not depend on the order of certificates of an unknown type', () => {
      const a = cert({ serial: 'A' });
      const b = cert({ serial: 'B' });
      const requests = [
        request({ submittedTime: '10:00:00', phone: 'one' }),
        request({ submittedTime: '10:05:00', phone: 'two' }),
      ];
      const phones = (certs: Certificate[]) =>
        Object.fromEntries(
          enrichCertificates(certs, requests).map((c) => [c.serial, c.phone]),
        );

      expect(phones([b, a])).toEqual(phones([a, b]));
    });

    it('serves the earliest issued keys first, whatever their serials', () => {
      const result = enrichCertificates(
        [
          cert({ serial: 'A', startDate: '2026-07-20' }),
          cert({ serial: 'B' }),
          cert({ serial: 'C' }),
        ],
        [
          request({ submittedTime: '10:00', phone: 'one' }),
          request({ submittedTime: '10:05', phone: 'two' }),
        ],
      );

      expect(result.slice(1).map((c) => c.phone)).toEqual(['one', 'two']);
    });

    it('returns certificates in the order they were given', () => {
      const certs = [cert({ serial: 'B' }), cert({ serial: 'A' })];

      expect(enrichCertificates(certs, []).map((c) => c.serial)).toEqual([
        'B',
        'A',
      ]);
    });

    it('compares key types regardless of case and spaces', () => {
      const certs = [
        cert({ serial: 'A', type: ' бухгалтер ' }),
        cert({ serial: 'B', type: 'директор' }),
      ];
      const requests = [
        request({
          keyType: 'Директор',
          submittedTime: '10:00:00',
          phone: 'dir',
        }),
        request({
          keyType: 'Бухгалтер',
          submittedTime: '10:05:00',
          phone: 'acc',
        }),
      ];

      expect(enrichCertificates(certs, requests).map((c) => c.phone)).toEqual([
        'acc',
        'dir',
      ]);
    });

    it('matches a certificate issued under initials to the same initials', () => {
      const person = 'ТЕСТЕНКО І.П.';

      expect(emailFor([request({ person })], cert({ name: person }))).toBe(
        'signer@example.com',
      );
    });

    it('prefers the certificate with exactly these initials to a full name', () => {
      const person = 'ТЕСТЕНКО І.П.';
      const result = enrichCertificates(
        [cert({ name: person }), cert({ serial: 'TEST-2' })],
        [request({ person })],
      );

      expect(result.map((c) => c.email)).toEqual([
        'signer@example.com',
        undefined,
      ]);
    });

    it.each(['', '   '])('treats %p in a request as no value', (phone) => {
      const [result] = enrichCertificates(
        [cert()],
        [
          request({ submittedAt: '2025-01-01', phone: 'real' }),
          request({ phone }),
        ],
      );

      expect(result?.phone).toBe('real');
    });

    it.each(['', '   '])('fills in %p on a certificate', (phone) => {
      const [result] = enrichCertificates(
        [cert({ phone })],
        [request({ phone: 'real' })],
      );

      expect(result?.phone).toBe('real');
    });

    it.each([
      ['9:05:00', '10:00:00'],
      ['9:05', '10:00'],
      ['10:00', '10:00:30'],
    ])('orders %s before %s', (earlier, later) => {
      const result = enrichCertificates(
        [cert({ serial: 'A' }), cert({ serial: 'B' })],
        [
          request({ submittedTime: later, phone: 'later' }),
          request({ submittedTime: earlier, phone: 'earlier' }),
        ],
      );

      expect(result.map((c) => c.phone)).toEqual(['earlier', 'later']);
    });
  });

  describe('result', () => {
    it('keeps all certificates when there are no requests', () => {
      const certs = [cert(), cert({ serial: 'TEST-2' })];

      expect(enrichCertificates(certs, [])).toEqual(certs);
    });

    it('never creates a certificate from a request', () => {
      expect(enrichCertificates([], [request()])).toEqual([]);
    });

    it('fills only the fields that the certificate does not have', () => {
      const [result] = enrichCertificates(
        [cert({ email: 'primary@example.com' })],
        [request({ phone: '+380000000000' })],
      );

      expect(result).toEqual(
        cert({ email: 'primary@example.com', phone: '+380000000000' }),
      );
    });

    it('does not mutate the input', () => {
      const certs = [cert()];

      enrichCertificates(certs, [request()]);

      expect(certs).toEqual([cert()]);
    });
  });
});

describe('readableRequests', () => {
  it('keeps a readable request as it is', () => {
    const whole = request({ keyType: 'Підпис', submittedTime: '10:00' });

    expect(readableRequests([whole])).toEqual([whole]);
  });

  it.each([
    ['null', null],
    ['a string', 'request'],
    ['without a person', { submittedAt: '2026-06-01' }],
    ['with a number as the person', { person: 1, submittedAt: '2026-06-01' }],
    ['without a filing day', { person: FULL }],
  ])('drops a request that is %s', (_, broken) => {
    expect(readableRequests([broken, request()])).toEqual([request()]);
  });

  it('drops the fields that are not text', () => {
    const broken = {
      ...request(),
      keyType: 7,
      phone: null,
      submittedTime: {},
      unknown: 'field',
    };

    expect(readableRequests([broken])).toEqual([request()]);
  });
});
