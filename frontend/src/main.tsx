import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { UIProvider } from './i18n';
import './style.css';
import './review.css';
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <UIProvider>
      <App />
    </UIProvider>
  </React.StrictMode>,
);
