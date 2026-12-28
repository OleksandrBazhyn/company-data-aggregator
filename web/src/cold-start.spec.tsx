import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import { refreshSession, signInDemo, signInOptions } from './api.js';
import { App } from './app.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([
  ['the way to sign in', signInOptions],
  ['the session', refreshSession],
  ['a demo sign-in', signInDemo],
])('waits for a sleeping server when asking for %s', async (_, ask) => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }));

  await expect(ask()).rejects.toThrow('503');

  // A free host takes about a minute to wake.
  expect(timeout).toHaveBeenCalledWith(90_000);
});

test('says why a long first answer is awaited', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  render(<App />);
  expect(screen.queryByText(/довше, ніж зазвичай/)).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(5_000));

  expect(screen.getByText(/довше, ніж зазвичай/)).toBeDefined();
});

test('does not wait as long again after a server which stayed silent', async () => {
  const waits: number[] = [];
  const original = AbortSignal.timeout.bind(AbortSignal);
  let last = 0;
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    last = ms;
    return original(ms);
  });
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/auth/refresh') waits.push(last);
    throw new DOMException('timed out', 'TimeoutError');
  });
  render(<App />);

  await screen.findByRole('button', { name: 'Спробувати ще раз' });

  expect(waits).toEqual([90_000, 15_000]);
});

test('explains a long sign-in to the demo', async () => {
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/auth/methods') {
      return new Response('{"demo":true,"maxBulkCodes":50}');
    }
    if (path === '/api/auth/refresh') {
      return new Response('{}', { status: 401 });
    }
    return new Promise(() => {});
  });
  render(<App />);
  const enter = await screen.findByRole('button', { name: /в демо/ });
  vi.useFakeTimers();

  fireEvent.click(enter);
  await act(() => vi.advanceTimersByTimeAsync(5_000));

  expect(screen.getByText(/довше, ніж зазвичай/)).toBeDefined();
});
