import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';

import { App } from './app.js';

afterEach(cleanup);

test('names the service and says there is nothing to use yet', () => {
  render(<App />);

  expect(
    screen.getByRole('heading', { level: 1, name: 'Company Data Aggregator' }),
  ).toBeDefined();
  expect(screen.getByRole('main').textContent).toContain(
    'no user interface yet',
  );
});
