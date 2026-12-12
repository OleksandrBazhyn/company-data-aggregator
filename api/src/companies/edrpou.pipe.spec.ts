import { EdrpouPipe } from './edrpou.pipe.js';
import { BadRequestException } from '@nestjs/common';

describe('EdrpouPipe', () => {
  const pipe = new EdrpouPipe();

  it.each(['12345678', '1234567890', '00000001'])('accepts %s', (code) => {
    expect(pipe.transform(code)).toBe(code);
  });

  it.each(['1234567', '123456789', '1234567a', 'abcdefgh', ''])(
    'rejects %s',
    (code) => {
      expect(() => pipe.transform(code)).toThrow(BadRequestException);
    },
  );
});
