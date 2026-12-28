import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Env } from '../config/env.js';
import {
  accessTokenKey,
  type AuthUser,
  verifyAccessToken,
} from './access-token.js';
import { bearerToken } from './bearer.js';
import { IS_PUBLIC } from './public.decorator.js';

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly disabled: boolean;
  private readonly key: string | undefined;

  constructor(
    private readonly reflector: Reflector,
    config: ConfigService<Env, true>,
  ) {
    this.disabled = config.get('AUTH_DISABLED', { infer: true });
    const secret = config.get('JWT_SECRET', { infer: true });
    this.key =
      secret &&
      accessTokenKey(secret, config.get('AUTH_DEMO_LOGIN', { infer: true }));

    const logger = new Logger(AuthGuard.name);
    if (this.disabled) {
      logger.warn('AUTH_DISABLED: requests are not authenticated');
    } else if (!this.key) {
      logger.warn('JWT_SECRET is not set: every protected request gets 401');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(
      IS_PUBLIC,
      [context.getHandler(), context.getClass()],
    );
    if (this.disabled || isPublic) return true;

    const token = bearerToken(context);
    const user =
      this.key && token ? verifyAccessToken(this.key, token) : undefined;
    if (!user) throw new UnauthorizedException();

    context.switchToHttp().getRequest<{ user?: AuthUser }>().user = user;
    return true;
  }
}
