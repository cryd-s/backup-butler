import '../styles/fonts.css';
import '../styles/tokens.css';
import '../styles/base.css';
import '../styles/controls.css';
import '../styles/items.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ProgramApp } from './ProgramApp.tsx';

// The page of the program for the PC (program.html), served by the program's own server.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ProgramApp />
  </StrictMode>,
);
