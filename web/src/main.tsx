import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './app.js';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App googleClientId={import.meta.env.VITE_GOOGLE_CLIENT_ID} />
  </StrictMode>,
);
