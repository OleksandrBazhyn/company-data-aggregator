import { isIP } from 'node:net';
import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import type { Env } from '../config/env.js';
import {
  type Bucket,
  RATE_LIMIT_BUCKET,
} from './rate-limit-bucket.decorator.js';
import { SKIPS_RATE_LIMIT } from './skip-rate-limit.decorator.js';

/** The address in an `X-Forwarded-For` entry: some proxies add the port. */
function withoutPort(entry: string): string {
  const match =
    /^\[([^\]]*)\](?::\d+)?$/.exec(entry) ?? /^([\d.]+):\d+$/.exec(entry);
  return match ? match[1] : entry;
}

/** The eight groups of an IPv6 address, however it was written. */
function groupsOf(address: string): number[] {
  // The URL parser writes any form of the address the same way, in hex only.
  const [head, tail] = new URL(`http://[${address}]`).hostname
    .slice(1, -1)
    .split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...zeros, ...right].map((group) => parseInt(group, 16));
}

/**
 * Whom a request is counted against. One IPv6 subscriber holds a whole /64, so
 * counting single addresses would not limit them. What is not an address is
 * counted against the peer of the connection: a client could vary it at will.
 */
export function clientOf(address: string, peer: string): string {
  let bare = withoutPort(address).split('%')[0];
  const version = isIP(bare) || isIP((bare = peer.split('%')[0]));
  if (version !== 6) return bare;

  const groups = groupsOf(bare);
  // An IPv4 address in IPv6 form: its /64 would hold the whole of IPv4.
  if (groups.slice(0, 6).join() === '0,0,0,0,0,65535') {
    return groups
      .slice(6)
      .flatMap((group) => [group >> 8, group & 255])
      .join('.');
  }
  return groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':');
}

/**
 * A fixed window for each client, counted in memory: every instance counts for
 * itself, and a restart forgets.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly windows = new Map<
    string,
    { requests: number; endsAt: number }
  >();
  private nextSweepAt = 0;

  constructor(
    private readonly reflector: Reflector,
    config: ConfigService<Env, true>,
  ) {
    this.limit = config.get('RATE_LIMIT', { infer: true });
    this.windowMs = config.get('RATE_LIMIT_WINDOW_SEC', { infer: true }) * 1000;
  }

  canActivate(context: ExecutionContext): boolean {
    const skipped = this.reflector.getAllAndOverride<boolean | undefined>(
      SKIPS_RATE_LIMIT,
      [context.getHandler(), context.getClass()],
    );
    if (skipped) return true;

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const bucket = this.reflector.getAllAndOverride<Bucket | undefined>(
      RATE_LIMIT_BUCKET,
      [context.getHandler(), context.getClass()],
    );
    const limit = bucket?.limit ?? this.limit;
    const windowMs = bucket?.windowSec
      ? bucket.windowSec * 1000
      : this.windowMs;
    const client = `${bucket?.name ?? ''} ${clientOf(
      request.ip ?? '',
      request.socket.remoteAddress ?? '',
    )}`;
    const now = performance.now();
    this.sweep(now);

    let window = this.windows.get(client);
    if (!window || now >= window.endsAt) {
      window = { requests: 0, endsAt: now + windowMs };
      this.windows.set(client, window);
    }
    window.requests += 1;
    if (window.requests <= limit) return true;

    http
      .getResponse<Response>()
      .setHeader('Retry-After', Math.ceil((window.endsAt - now) / 1000));
    throw new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
  }

  /** Once a window, so that clients which left do not stay in memory. */
  private sweep(now: number): void {
    if (now < this.nextSweepAt) return;
    this.nextSweepAt = now + this.windowMs;
    for (const [client, window] of this.windows) {
      if (now >= window.endsAt) this.windows.delete(client);
    }
  }
}
