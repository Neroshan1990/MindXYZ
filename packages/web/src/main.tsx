import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './settings'; // applies the theme before the first render
import { App } from './App';
import { startMobileHistory } from './mobileHistory';
import { registerServiceWorker } from './pwa';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');

startMobileHistory();
registerServiceWorker();

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
