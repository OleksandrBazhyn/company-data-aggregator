import { SetMetadata } from '@nestjs/common';

export const SKIPS_RATE_LIMIT = 'skipsRateLimit';

/** Leaves a route out of the count of requests. */
export const SkipRateLimit = () => SetMetadata(SKIPS_RATE_LIMIT, true);
