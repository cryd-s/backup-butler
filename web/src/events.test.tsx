import type { LiveRun, StateResponse } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, getState } from './api.ts';
import { ServerEventsProvider, shownRun, useEndedRunId, useLiveRun } from './events.ts';
import { Gate, SessionProvider, useSession } from './session.tsx';

vi.mock('./api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api.ts')>()),
  getState: vi.fn(),
}));

/** Stands in for the browser's EventSource; the test plays the server and the browser. */
class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readyState = FakeEventSource.CONNECTING;
  /** True once the app closed it. */
  closedByApp = false;

  constructor(url: string | URL) {
    super();
    this.url = String(url);
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.closedByApp = true;
  }

  /** The server answered: the stream is open. */
  open(): void {
    this.readyState = FakeEventSource.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  /** One event from the server, its content as JSON. */
  emit(type: string, data: unknown): void {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }

  /** The connection broke; the browser connects again by itself. */
  drop(): void {
    this.readyState = FakeEventSource.CONNECTING;
    this.dispatchEvent(new Event('error'));
  }

  /** The browser gave up for good, as when the server refuses the session. */
  fail(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.dispatchEvent(new Event('error'));
  }
}

const signedIn: StateResponse = {
  setupDone: true, loggedIn: true, demo: false, username: 'chef', version: '0.1.0',
  setupCodeNeeded: false,
  backupPasswordSet: true, emergencyKeyConfirmed: true, firstTargetAdded: true, connectAllowed: false, connectHint: false, assistantOpen: false,
};
const signedOut: StateResponse = { ...signedIn, loggedIn: false, username: null };

const dokumente: LiveRun = { id: 'r1', itemName: 'Dokumente', itemIndex: 1, itemCount: 3, percent: 0.43, waiting: 0 };

function LiveRunText() {
  const run = useLiveRun();
  return <p>{run === null ? 'Kein Lauf' : `${run.itemName ?? ''}, ${run.itemIndex} von ${run.itemCount}`}</p>;
}

/** A button that loads the session again, as the rail does after signing out. */
function ReloadSession() {
  const { refresh } = useSession();
  return (
    <button type="button" onClick={() => void refresh()}>
      Neu laden
    </button>
  );
}

const source = () => FakeEventSource.instances.at(-1)!;

async function renderSignedIn(children: ReactNode = <LiveRunText />) {
  vi.mocked(getState).mockResolvedValue(signedIn);
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const view = render(
    <SessionProvider>
      <Gate setup={<p>SETUP</p>} login={<p>LOGIN</p>} setupBackup={<p>SETUP-BACKUP</p>}>
        <QueryClientProvider client={client}>
          <ServerEventsProvider>
            <p>APP</p>
            {children}
          </ServerEventsProvider>
        </QueryClientProvider>
      </Gate>
    </SessionProvider>,
  );
  await screen.findByText('APP');
  // findByText sees the commit; the provider connects in an effect that may still be pending.
  await act(async () => undefined);
  return { client, invalidate, view };
}

beforeEach(() => {
  vi.mocked(getState).mockReset();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ServerEventsProvider', () => {
  it('connects to the live stream once signed in', async () => {
    await renderSignedIn();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(source().url).toBe('/api/events');
  });

  it('follows the running backup', async () => {
    await renderSignedIn();
    expect(screen.getByText('Kein Lauf')).toBeInTheDocument();
    act(() => {
      source().open();
      source().emit('run', dokumente);
    });
    expect(screen.getByText('Dokumente, 1 von 3')).toBeInTheDocument();
    act(() => source().emit('run', { ...dokumente, itemName: 'Fotos', itemIndex: 2, percent: null }));
    expect(screen.getByText('Fotos, 2 von 3')).toBeInTheDocument();
    act(() => source().emit('run', null));
    expect(screen.getByText('Kein Lauf')).toBeInTheDocument();
  });

  it.each([
    ['overview', ['overview']],
    ['runs', ['runs']],
    ['targets', ['targets']],
    ['notify', ['notify']],
  ])('reloads the %s when the server says it changed', async (what, queryKey) => {
    const { invalidate } = await renderSignedIn();
    act(() => {
      source().open();
      source().emit('changed', { what });
    });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey });
  });

  it('reloads everything after reconnecting', async () => {
    const { invalidate } = await renderSignedIn();
    act(() => source().open());
    // The first answer comes together with the page's own queries.
    expect(invalidate).not.toHaveBeenCalled();
    act(() => {
      source().drop();
      source().open();
    });
    expect(invalidate).toHaveBeenCalledTimes(4);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['overview'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['runs'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['targets'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['notify'] });
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('shows nothing when the browser connects again by itself', async () => {
    await renderSignedIn();
    act(() => {
      source().open();
      source().emit('run', dokumente);
      source().drop();
    });
    expect(screen.getByText('Dokumente, 1 von 3')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getState).toHaveBeenCalledTimes(1);
    expect(source().closedByApp).toBe(false);
  });

  it('asks the session once when the stream gives up, so the login page appears', async () => {
    await renderSignedIn();
    vi.mocked(getState).mockResolvedValue(signedOut);
    act(() => {
      source().open();
      source().fail();
    });
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
    expect(getState).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('closes the stream on logout', async () => {
    await renderSignedIn(<ReloadSession />);
    act(() => source().open());
    vi.mocked(getState).mockResolvedValue(signedOut);
    await userEvent.click(screen.getByRole('button', { name: 'Neu laden' }));
    expect(await screen.findByText('LOGIN')).toBeInTheDocument();
    expect(source().closedByApp).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('closes the stream when it goes away', async () => {
    const { view } = await renderSignedIn();
    act(() => source().open());
    view.unmount();
    expect(source().closedByApp).toBe(true);
  });

  it('renders only the components that follow the run', async () => {
    let pageRenders = 0;
    function Page() {
      pageRenders += 1;
      return <p>Seite</p>;
    }
    const { invalidate } = await renderSignedIn(
      <>
        <Page />
        <LiveRunText />
      </>,
    );
    const before = pageRenders;
    act(() => {
      source().open();
      for (const percent of [0.1, 0.2, 0.3]) source().emit('run', { ...dokumente, percent });
    });
    expect(screen.getByText('Dokumente, 1 von 3')).toBeInTheDocument();
    expect(pageRenders).toBe(before);
    expect(invalidate).not.toHaveBeenCalled();
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('ignores an event it cannot read', async () => {
    const { invalidate } = await renderSignedIn();
    act(() => {
      source().open();
      source().emit('run', dokumente);
      source().dispatchEvent(new MessageEvent('run', { data: '{kaputt' }));
      source().emit('changed', { what: 'weather' });
    });
    expect(screen.getByText('Dokumente, 1 von 3')).toBeInTheDocument();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('works without EventSource', async () => {
    vi.stubGlobal('EventSource', undefined);
    await renderSignedIn();
    expect(screen.getByText('Kein Lauf')).toBeInTheDocument();
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});

describe('ServerEventsProvider after the stream gave up', () => {
  // Only the provider's own timers are faked; React and the promises run as usual.
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The stream gives up; after `ms`, and not a moment before, a new one is opened on /api/events. */
  async function expectReopenAfter(ms: number) {
    const count = FakeEventSource.instances.length;
    act(() => source().fail());
    await advance(ms - 1);
    expect(FakeEventSource.instances).toHaveLength(count);
    await advance(1);
    expect(FakeEventSource.instances).toHaveLength(count + 1);
    expect(source().url).toBe('/api/events');
  }

  it('opens a new stream after 5 s while the session is still valid, and reloads everything when it opens', async () => {
    const { invalidate } = await renderSignedIn();
    fakeTimers();
    act(() => source().open());
    await expectReopenAfter(5_000);
    expect(getState).toHaveBeenCalledTimes(2);
    expect(invalidate).not.toHaveBeenCalled();
    act(() => {
      source().open();
      source().emit('run', dokumente);
    });
    expect(invalidate).toHaveBeenCalledTimes(4);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['overview'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['runs'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['targets'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['notify'] });
    expect(screen.getByText('Dokumente, 1 von 3')).toBeInTheDocument();
  });

  it('keeps trying when the session cannot be asked either', async () => {
    await renderSignedIn();
    fakeTimers();
    vi.mocked(getState).mockRejectedValueOnce(new ApiFailure(502, 'unknown'));
    await expectReopenAfter(5_000);
    expect(screen.getByText('APP')).toBeInTheDocument();
    expect(getState).toHaveBeenCalledTimes(2);
  });

  it('reloads everything when a new stream opens, even if the first one never did', async () => {
    const { invalidate } = await renderSignedIn();
    fakeTimers();
    await expectReopenAfter(5_000);
    act(() => source().open());
    expect(invalidate).toHaveBeenCalledTimes(4);
  });

  it('waits twice as long after each failed try, at most a minute, and starts over after an open', async () => {
    await renderSignedIn();
    fakeTimers();
    for (const ms of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) await expectReopenAfter(ms);
    act(() => source().open());
    await expectReopenAfter(5_000);
    await expectReopenAfter(10_000);
  });

  it('opens nothing when it goes away before the timer fires', async () => {
    const { view } = await renderSignedIn();
    fakeTimers();
    act(() => source().fail());
    await advance(1_000);
    view.unmount();
    await advance(120_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('opens nothing after a logout while it waits', async () => {
    await renderSignedIn(<ReloadSession />);
    fakeTimers();
    act(() => source().fail());
    await advance(1_000);
    vi.mocked(getState).mockResolvedValue(signedOut);
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Neu laden' }));
    });
    await advance(0);
    expect(screen.getByText('LOGIN')).toBeInTheDocument();
    await advance(120_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('opens nothing when the session says the person is logged out', async () => {
    await renderSignedIn();
    fakeTimers();
    vi.mocked(getState).mockResolvedValue(signedOut);
    act(() => source().fail());
    await advance(0);
    expect(screen.getByText('LOGIN')).toBeInTheDocument();
    await advance(120_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(getState).toHaveBeenCalledTimes(2);
  });
});

describe('useLiveRun', () => {
  it('has no run outside the provider', () => {
    render(<LiveRunText />);
    expect(screen.getByText('Kein Lauf')).toBeInTheDocument();
  });
});

function EndedRunText() {
  const ended = useEndedRunId();
  return <p>{ended === null ? 'Keiner beendet' : `Beendet: ${ended}`}</p>;
}

describe('useEndedRunId', () => {
  it('names the run whose end the stream told last', async () => {
    await renderSignedIn(<EndedRunText />);
    expect(screen.getByText('Keiner beendet')).toBeInTheDocument();
    act(() => {
      source().open();
      // The first frame tells that nothing runs: no run has ended.
      source().emit('run', null);
    });
    expect(screen.getByText('Keiner beendet')).toBeInTheDocument();
    act(() => {
      source().emit('run', { ...dokumente, id: 'a' });
      source().emit('run', null);
    });
    expect(screen.getByText('Beendet: a')).toBeInTheDocument();
    act(() => {
      source().emit('run', { ...dokumente, id: 'b' });
      source().emit('run', { ...dokumente, id: 'b', percent: 0.9 });
      source().emit('run', null);
    });
    expect(screen.getByText('Beendet: b')).toBeInTheDocument();
  });

  it('stays as it was when the stream only loses the connection', async () => {
    await renderSignedIn(
      <>
        <LiveRunText />
        <EndedRunText />
      </>,
    );
    act(() => {
      source().open();
      source().emit('run', { ...dokumente, id: 'a' });
      source().emit('run', null);
      source().emit('run', { ...dokumente, id: 'b' });
      source().fail();
    });
    // The run is no longer shown, yet it did not end.
    expect(screen.getByText('Kein Lauf')).toBeInTheDocument();
    expect(screen.getByText('Beendet: a')).toBeInTheDocument();
  });

  it('has no run outside the provider', () => {
    render(<EndedRunText />);
    expect(screen.getByText('Keiner beendet')).toBeInTheDocument();
  });
});

describe('shownRun', () => {
  const a: LiveRun = { ...dokumente, id: 'a' };
  const b: LiveRun = { ...dokumente, id: 'b', itemName: 'Fotos' };

  it('takes the run of the stream first', () => {
    expect(shownRun(a, b, null)).toBe(a);
    expect(shownRun(a, b, 'a')).toBe(a);
  });

  it('takes the run of the overview while the stream shows none, unless it is the one that ended last', () => {
    expect(shownRun(null, a, 'a')).toBeNull();
    expect(shownRun(null, b, 'a')).toBe(b);
    expect(shownRun(null, b, null)).toBe(b);
    expect(shownRun(null, null, 'a')).toBeNull();
  });
});
