import {
  BadRequestException,
  Injectable,
  type PipeTransform,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as z from 'zod';
import type { Env } from '../config/env.js';
import { isCompanyCode } from '../domain/code.js';

/** Far below the 100 kB the body parser takes. */
export const MAX_BULK_CODES = 500;
/** Anybody gets into a demo, and every code is written to its database. */
export const DEMO_MAX_BULK_CODES = 50;

export const maxBulkCodes = (demo: boolean) =>
  demo ? DEMO_MAX_BULK_CODES : MAX_BULK_CODES;

const body = z.object({ codes: z.array(z.unknown()).min(1) });

/** The codes of a body, trimmed and each once. */
@Injectable()
export class BulkCodesPipe implements PipeTransform<unknown, string[]> {
  constructor(private readonly config: ConfigService<Env, true>) {}

  transform(value: unknown): string[] {
    const max = maxBulkCodes(
      this.config.get('AUTH_DEMO_LOGIN', { infer: true }),
    );
    const result = body.safeParse(value);
    if (!result.success || result.data.codes.length > max) {
      throw new BadRequestException(
        `codes must be a list of 1 to ${max} codes`,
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
