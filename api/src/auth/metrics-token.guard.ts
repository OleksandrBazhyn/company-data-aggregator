import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { bearerToken } from './bearer.js';

/** Equal in length whatever was sent, as `timingSafeEqual` requires. */
const digest = (value: string) => createHash('sha256').update(value).digest();

/** A static token: Prometheus cannot renew an access token. */
@Injectable()
export class MetricsTokenGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(context: ExecutionContext): boolean {
    if (this.config.get('AUTH_DISABLED', { infer: true })) return true;

    const expected = this.config.get('METRICS_TOKEN', { infer: true });
    const sent = bearerToken(context);
    if (expected && sent && timingSafeEqual(digest(sent), digest(expected))) {
      return true;
    }
    throw new UnauthorizedException();
  }
}
