import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';

export const CSRF_HEADER = 'X-Requested-With';

/**
 * For the routes which set or read the cookie. `SameSite` is per site, so a page
 * of a sibling subdomain sends the cookie too; a header of its own it cannot add
 * without a preflight, which this origin does not grant with credentials.
 */
@Injectable()
export class CsrfHeaderGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.headers[CSRF_HEADER.toLowerCase()]) return true;
    throw new ForbiddenException(`The ${CSRF_HEADER} header is required`);
  }
}
