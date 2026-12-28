import { SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_BUCKET = 'rateLimitBucket';

/**
 * Gives a route a count of its own, so that requests elsewhere from the same
 * address cannot use up its limit.
 */
export const RateLimitBucket = (name: string) =>
  SetMetadata(RATE_LIMIT_BUCKET, name);
