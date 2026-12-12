import { isCompanyCode } from './code.js';

describe('isCompanyCode', () => {
  it.each(['12345678', '00000000', '1234567890'])('accepts %p', (value) => {
    expect(isCompanyCode(value)).toBe(true);
  });

  it.each([
    '',
    '1234567',
    '123456789',
    '12345678901',
    '1234567a',
    ' 12345678',
    '12345678\n',
  ])('rejects %p', (value) => {
    expect(isCompanyCode(value)).toBe(false);
  });
});
