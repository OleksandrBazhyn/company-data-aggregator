import type { ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

export function bearerToken(context: ExecutionContext): string | undefined {
  const { headers } = context.switchToHttp().getRequest<Request>();
  return /^Bearer (\S+)$/i.exec(headers.authorization ?? '')?.[1];
}
