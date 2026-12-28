import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import type { Env } from '../config/env.js';

/** `.invalid` is reserved (RFC 2606): no account of Google can be there. */
export const DEMO_EMAIL_DOMAIN = '@demo.invalid';

export const DEMO_NAME = 'Демо-користувач';

export const isDemoEmail = (email: string) =>
  email.toLowerCase().endsWith(DEMO_EMAIL_DOMAIN);

/** Every sign-in writes a user, so far fewer than other requests. */
export const DEMO_RATE_LIMIT = { limit: 10, windowSec: 60 * 60 };

/** Over all addresses, as one visitor may have many. */
export const DEMO_SIGN_INS_PER_HOUR = 100;

const HOUR_MS = 60 * 60 * 1000;

/** A fixed window, counted in memory: a restart forgets. */
@Injectable()
export class DemoCapGuard implements CanActivate {
  private signIns = 0;
  private endsAt = 0;

  canActivate(context: ExecutionContext): boolean {
    const now = performance.now();
    if (now >= this.endsAt) {
      this.signIns = 0;
      this.endsAt = now + HOUR_MS;
    }
    this.signIns += 1;
    if (this.signIns <= DEMO_SIGN_INS_PER_HOUR) return true;

    context
      .switchToHttp()
      .getResponse<Response>()
      .setHeader('Retry-After', Math.ceil((this.endsAt - now) / 1000));
    throw new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** Without the demo its route answers as one which does not exist. */
@Injectable()
export class DemoGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(): boolean {
    if (this.config.get('AUTH_DEMO_LOGIN', { infer: true })) return true;
    throw new NotFoundException();
  }
}
