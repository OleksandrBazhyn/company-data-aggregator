import { Injectable } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';
import { SOURCE_STATES, type SourceState } from '../alerts/source-state.js';
import type {
  ProviderErrorClass,
  ProviderResponse,
} from '../providers/provider.interface.js';
import type { BreakerState } from '../resilience/breaker-provider.js';

const BREAKER_STATES: readonly BreakerState[] = ['closed', 'open', 'half-open'];

type Outcome =
  Exclude<ProviderResponse['status'], 'failed'> | ProviderErrorClass;

// A record, so that a new outcome cannot be left out of the zeros.
const OUTCOMES: Record<Outcome, true> = {
  found: true,
  not_found: true,
  unknown: true,
  transient: true,
  blocked: true,
  bad_content: true,
  our_fault: true,
};

/** Dense around the default timeout of an attempt and the deadline (D-12). */
const DURATION_BUCKETS = [0.1, 0.25, 0.5, 1, 2, 3, 4, 5, 7.5, 10, 20, 30, 60];

/**
 * The metrics of one application. No label may carry a company code, a path or
 * the text of an error (invariant 7).
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  private readonly breakers = new Map<string, () => BreakerState>();
  private readonly states = new Map<string, () => SourceState>();
  private readonly calls = new Counter({
    name: 'source_calls_total',
    help: 'Calls that reached a source, by their status or error class',
    labelNames: ['source', 'outcome'],
    registers: [this.registry],
  });
  private readonly durations = new Histogram({
    name: 'source_call_duration_seconds',
    help: 'How long a source took to answer, or until the call was given up',
    labelNames: ['source'],
    buckets: DURATION_BUCKETS,
    registers: [this.registry],
  });
  private readonly lookups = new Counter({
    name: 'source_cache_lookups_total',
    help: 'Lookups of a source, by whether the cache answered (refresh is not counted)',
    labelNames: ['source', 'result'],
    registers: [this.registry],
  });
  private readonly requests = new Counter({
    name: 'http_requests_total',
    help: 'HTTP requests to the API, by route template and status',
    labelNames: ['method', 'route', 'status'],
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
    const breakers = this.breakers;
    new Gauge({
      name: 'source_breaker_state',
      help: '1 for the state the circuit breaker of a source is in',
      labelNames: ['source', 'state'],
      registers: [this.registry],
      collect() {
        for (const [source, current] of breakers) {
          for (const state of BREAKER_STATES) {
            this.set({ source, state }, Number(current() === state));
          }
        }
      },
    });
    const states = this.states;
    new Gauge({
      name: 'source_state',
      help: '1 for the state a source is in',
      labelNames: ['source', 'state'],
      registers: [this.registry],
      collect() {
        for (const [source, current] of states) {
          for (const state of SOURCE_STATES) {
            this.set({ source, state }, Number(current() === state));
          }
        }
      },
    });
  }

  sourceCall(
    source: string,
    response: ProviderResponse,
    durationMs: number,
  ): void {
    const outcome =
      response.status === 'failed' ? response.errorClass : response.status;
    this.calls.inc({ source, outcome });
    this.durations.observe({ source }, durationMs / 1000);
  }

  cacheLookup(source: string, result: 'hit' | 'miss'): void {
    this.lookups.inc({ source, result });
  }

  /**
   * Every series of the source starts at zero, so that its first failure is
   * seen as an increase.
   */
  registerSource(
    source: string,
    breakerState: () => BreakerState,
    sourceState: () => SourceState,
  ): void {
    this.breakers.set(source, breakerState);
    this.states.set(source, sourceState);
    for (const outcome of Object.keys(OUTCOMES)) {
      this.calls.inc({ source, outcome }, 0);
    }
    for (const result of ['hit', 'miss']) {
      this.lookups.inc({ source, result }, 0);
    }
  }

  /** An Express middleware. Counts a request when its connection is done with. */
  readonly countRequest = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    res.once('close', () => {
      const path = (req.route as { path: string } | undefined)?.path;
      this.requests.inc({
        method: req.method,
        // The template, never the path: a path carries the company code.
        // A wildcard is the catch-all of a module middleware, not a route.
        route: !path || path.includes('*') ? 'unmatched' : path,
        status: res.writableFinished ? res.statusCode : 'aborted',
      });
    });
    next();
  };
}
