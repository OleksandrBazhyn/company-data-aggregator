/**
 * Runs what changes the refresh cookie one at a time across the tabs: a token
 * sent again after its successor was used looks stolen to the API, which then
 * ends every session. A browser without Web Locks does without.
 */
export function withSessionLock<T>(work: () => Promise<T>): Promise<T> {
  return navigator.locks
    ? navigator.locks.request('session', () => work())
    : work();
}
