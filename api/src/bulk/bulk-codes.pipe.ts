import {
  BadRequestException,
  Injectable,
  type PipeTransform,
} from '@nestjs/common';
import * as z from 'zod';
import { isCompanyCode } from '../domain/code.js';

/** Far below the 100 kB the body parser takes. */
export const MAX_BULK_CODES = 500;

const body = z.object({
  codes: z.array(z.unknown()).min(1).max(MAX_BULK_CODES),
});

/** The codes of a body, trimmed and each once. */
@Injectable()
export class BulkCodesPipe implements PipeTransform<unknown, string[]> {
  transform(value: unknown): string[] {
    const result = body.safeParse(value);
    if (!result.success) {
      throw new BadRequestException(
        `codes must be a list of 1 to ${MAX_BULK_CODES} codes`,
      );
    }
    const codes = result.data.codes.map((code) =>
      typeof code === 'string' ? code.trim() : '',
    );
    // Positions, not values: a wrong code may still be a tax number.
    const invalid = codes.flatMap((code, i) =>
      isCompanyCode(code) ? [] : [i + 1],
    );
    if (invalid.length) {
      throw new BadRequestException(
        `Codes must be 8 or 10 digits; invalid at positions ${invalid.join(', ')}`,
      );
    }
    return [...new Set(codes)];
  }
}
