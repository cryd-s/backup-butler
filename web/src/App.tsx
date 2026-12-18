import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { ApiFailure } from './api.ts';
import { TopBar } from './components/TopBar.tsx';
import { ServerEventsProvider } from './events.ts';
import { GoogleSetup } from './pages/GoogleSetup.tsx';
import { Help } from './pages/Help.tsx';
import { Log } from './pages/Log.tsx';
import { Login } from './pages/Login.tsx';
import { Overview } from './pages/Overview.tsx';
import { Restore } from './pages/Restore.tsx';
import { Settings } from './pages/Settings.tsx';
import { Setup } from './pages/Setup.tsx';
import { SetupBackup } from './pages/SetupBackup.tsx';
import { Gate, SessionProvider, useSession } from './session.tsx';
import { t } from './strings.ts';
import './styles/shell.css';

/** A failed query with status 401 means the session ended: load the state again. */
export function createQueryClient(onUnauthorized: () => void): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // A 401 is final: retrying only delays the refresh. A 504 too: the disk is still busy with the access given up
        // on, and the page says to try again in half a minute.
        retry: (count, error) =>
          !(error instanceof ApiFailure && (error.status === 401 || error.status === 504)) && count < 3,
      },
    },
    queryCache: new QueryCache({
      onError: (error) => {
        if (error instanceof ApiFailure && error.status === 401) onUnauthorized();
      },
    }),
  });
}

/** The signed-in app: the top bar, the demo hint above every page, the page below. */
function SignedIn() {
  const { state, refresh } = useSession();
  const [client] = useState(() => createQueryClient(() => void refresh()));
  return (
    <QueryClientProvider client={client}>
      <ServerEventsProvider>
        <BrowserRouter>
          <div className="shell">
            <TopBar />
            {state.demo && <p className="shell-demo">{t.shell.demoHint}</p>}
            <main className="shell-main">
              <Routes>
                <Route path="/" element={<Overview />} />
                <Route path="/wiederherstellen" element={<Restore />} />
                <Route path="/protokoll" element={<Log />} />
                <Route path="/einstellungen" element={<Settings />} />
                <Route path="/einstellungen/google" element={<GoogleSetup />} />
                <Route path="/hilfe" element={<Help />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </main>
          </div>
        </BrowserRouter>
      </ServerEventsProvider>
    </QueryClientProvider>
  );
}

export function App() {
  return (
    <SessionProvider>
      <Gate setup={<Setup />} login={<Login />} setupBackup={<SetupBackup />}>
        <SignedIn />
      </Gate>
    </SessionProvider>
  );
}
