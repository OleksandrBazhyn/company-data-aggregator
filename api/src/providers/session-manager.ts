import { Logger } from '@nestjs/common';
import type {
  ProviderFailure,
  ProviderResponse,
} from './provider.interface.js';

export const LOGIN_PAUSE_MS = 60_000;

/** A login is often the slowest thing a source does: tens of seconds. */
export const DEFAULT_LOGIN_TIMEOUT_MS = 30_000;

/**
 * Enough for a session which lives half an hour, and far below the 1440 attempts
 * a day that the pause alone would let through to a source rejecting them.
 */
export const DEFAULT_LOGINS_PER_DAY = 50;

const DAY_MS = 24 * 60 * 60_000;

/** What a call with a session returns when the source no longer accepts it. */
export const SESSION_EXPIRED = Symbol('SESSION_EXPIRED');

export type LoginResult<S> =
  { status: 'signed_in'; session: S } | ProviderFailure;

export interface SessionOptions<S> {
  /** For the log. */
  name: string;
  /**
   * Signs in to the source. Expected failures are returned: a rejected login is
   * `our_fault` with the reason `auth`. It must stop its work on abort.
   */
  login: (signal: AbortSignal) => Promise<LoginResult<S>>;
  loginTimeoutMs?: number;
  /** Attempts in any 24 h, failed ones included. */
  loginsPerDay?: number;
}

/** A copy of the login result, so that two logins never count as one. */
interface Held<S> {
  status: 'signed_in';
  session: S;
  /** Whether the source has ever answered a call with it. */
  accepted?: true;
}

/**
 * One session of a source for all its calls: frequent logins may lock the
 * account. Providers which share an account share one manager.
 *
 * The login belongs to no caller, each one only stops waiting on its own signal
 * (D-12). After a failed login the same failure is given for `LOGIN_PAUSE_MS`
 * with no new attempt. The count of logins lives in memory, so a restart
 * forgets it.
 */
export class SessionManager<S> {
  private readonly logger = new Logger(SessionManager.name);
  private held: Held<S> | undefined;
  private pending: Promise<Held<S> | ProviderFailure> | undefined;
  /** Of the latest attempt; absent once one succeeds. */
  private failure: ProviderFailure | undefined;
  private pausedUntil = 0;
  /** Times of the attempts of the last 24 h, oldest first. */
  private attempts: number[] = [];
  private spentLogged = false;

  constructor(
    private readonly options: SessionOptions<S>,
    /** Monotonic, so that a change of the system time cannot move the pause. */
    private readonly now: () => number = () => performance.now(),
  ) {}

  /**
   * Calls the source with the session, signing in first if there is none. If the
   * session has expired, signs in once more and repeats the call.
   */
  async run(
    work: (session: S) => Promise<ProviderResponse | typeof SESSION_EXPIRED>,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) return timeout();
      const held = this.held ?? (await waitFor(this.signIn(), signal));
      if (held.status === 'failed') return { ...held };

      const response = await work(held.session);
      if (response !== SESSION_EXPIRED) {
        if (response.status !== 'failed') held.accepted = true;
        return response;
      }
      // Another call may have replaced it already.
      if (this.held === held) {
        this.held = undefined;
        // Refused before it ever worked: more logins would not help.
        if (!held.accepted) {
          this.logger.warn(`"${this.options.name}" refused a new session`);
          this.pause(expired());
        }
      }
    }
    return expired();
  }

  private signIn(): Promise<Held<S> | ProviderFailure> {
    if (this.pending) return this.pending;
    const now = this.now();
    if (this.failure && now < this.pausedUntil) {
      return Promise.resolve(this.failure);
    }

    const limit = this.options.loginsPerDay ?? DEFAULT_LOGINS_PER_DAY;
    this.attempts = this.attempts.filter((at) => now - at < DAY_MS);
    if (this.attempts.length >= limit) {
      if (!this.spentLogged) {
        this.spentLogged = true;
        this.logger.warn(
          `The logins to "${this.options.name}" are spent: ${limit} in 24 h`,
        );
      }
      // A refusal of access stays: old data must not hide a rejected login (D-10).
      const { errorClass } = this.failure ?? {};
      return Promise.resolve(
        errorClass === 'our_fault' || errorClass === 'blocked'
          ? this.failure!
          : { status: 'failed', errorClass: 'transient', reason: 'auth' },
      );
    }
    this.spentLogged = false;
    this.attempts.push(now);

    this.pending = this.login().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async login(): Promise<Held<S> | ProviderFailure> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<ProviderFailure>((resolve) => {
      timer = setTimeout(() => {
        resolve(timeout());
        controller.abort();
      }, this.options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
    });

    try {
      const result = await Promise.race([
        this.options.login(controller.signal),
        deadline,
      ]);
      if (result.status === 'failed') {
        this.logger.warn(
          `The login to "${this.options.name}" failed: ${result.errorClass}/${result.reason}`,
        );
        this.pause(result);
        return result;
      }
      this.failure = undefined;
      this.held = { status: 'signed_in', session: result.session };
      return this.held;
    } catch (error) {
      // Without the message, which may quote what the source was given.
      const { name } = error as { name?: string };
      this.logger.warn(`The login to "${this.options.name}" threw: ${name}`);
      // A rejection is a bug in the adapter (D-22), and may follow a real attempt.
      this.pause({
        status: 'failed',
        errorClass: 'bad_content',
        reason: 'parse',
      });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private pause(failure: ProviderFailure): void {
    this.failure = { ...failure };
    this.pausedUntil = this.now() + LOGIN_PAUSE_MS;
  }
}

function timeout(): ProviderFailure {
  return { status: 'failed', errorClass: 'transient', reason: 'timeout' };
}

function expired(): ProviderFailure {
  return { status: 'failed', errorClass: 'bad_content', reason: 'auth' };
}

/** Lets one caller leave on its signal while the shared login goes on. */
function waitFor<T>(
  shared: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | ProviderFailure> {
  if (!signal) return shared;

  return new Promise((resolve, reject) => {
    const leave = () => resolve(timeout());
    signal.addEventListener('abort', leave, { once: true });
    void shared
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', leave));
  });
}
