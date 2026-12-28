import { SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_BUCKET = 'rateLimitBucket';

export interface Bucket {
  name: string;
  /** Instead of `RATE_LIMIT`. */
  limit?: number;
  /** Instead of `RATE_LIMIT_WINDOW_SEC`. */
  windowSec?: number;
}

/**
 * Gives a route a count of its own, so that requests elsewhere from the same
 * address cannot use up its limit.
 */
export const RateLimitBucket = (name: string, own: Omit<Bucket, 'name'> = {}) =>
  SetMetadata(RATE_LIMIT_BUCKET, { name, ...own } satisfies Bucket);
