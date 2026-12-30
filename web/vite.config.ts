import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // Same origin as the API, so it needs no CORS.
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
    // Google asks for it to sign in over http://localhost.
    headers: { 'Referrer-Policy': 'no-referrer-when-downgrade' },
  },
  test: {
    environment: 'jsdom',
    setupFiles: './src/test-setup.ts',
    // Above the wait for an element, so that its own error is the one shown.
    testTimeout: 20_000,
  },
});
