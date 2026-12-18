import type { ApiErrorCode, FailureReason, RestoreFolder, RunDetail, RunStep, StateView } from '@api';
import { onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, type ClientErrorCode } from '../api.ts';
import { outcomeOf } from '../restore/RestoreProgress.tsx';
import { targetFailureText } from '../restore/RestoreView.tsx';
import { t } from '../strings.ts';
import { PC_FOLDERS, programHost } from './host.ts';
import { ProgramApp } from './ProgramApp.tsx';
import { fakeServer, json, never, NOTHING_OPEN, refusal, SESSION } from './test-server.ts';

/** What the program never says of itself (F5). */
const APP_WORDS = /\b[Dd]ie App\b|Protokoll|Container|Datenordner/;

/** Sample arguments for the text functions: the root, a name with spaces, one and two. */
const SAMPLES: (string | number)[] = ['/', 'Meine Bilder 2024', 1, 2];

/** Every text of a texts object with its key: plain strings, nested groups, and functions called with each sample. */
function textsOf(value: unknown, key: string): [string, string][] {
  if (typeof value === 'string') return [[key, value]];
  if (typeof value === 'function') {
    const fn = value as (...args: unknown[]) => unknown;
    return SAMPLES.flatMap((sample) => textsOf(fn(...Array.from({ length: fn.length }, () => sample)), key));
  }
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([name, one]) => textsOf(one, key === '' ? name : `${key}.${name}`));
  return [];
}

const STATE_ID = 'c'.repeat(64);
const OPEN = { targetId: 't1', name: 'Lokale Platte', kind: 'local' as const };
const FOLDERS: RestoreFolder[] = [
  { itemId: 'i1', name: 'Fotos', path: '/mnt/user/Fotos', enabled: false, targets: [{ id: 't1', name: 'Lokale Platte', kind: 'local', ticked: true }] },
];
const STATES: { states: StateView[] } = {
  states: [{ id: STATE_ID, time: '2026-11-28T03:12:00Z', sizeBytes: 1000, addedBytes: 10, files: 2, newest: true, leavesSoon: false }],
};
const ENTRIES = { path: '/', entries: [{ name: 'Urlaub.jpg', type: 'file', size: 1, mtime: null }], total: 1, truncated: false };
const FOLDER = '/api/restore/targets/t1/folders/i1';

let server: ReturnType<typeof fakeServer>;

/** A stand-in for EventSource: the test fires its events. */
class FakeSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static all: FakeSource[] = [];
  readyState = FakeSource.CONNECTING;
  readonly listeners = new Map<string, ((event: Event) => void)[]>();
  constructor() {
    FakeSource.all.push(this);
  }
  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close(): void {
    this.readyState = FakeSource.CLOSED;
  }
  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener(new Event(type));
  }
  /** An event with data, as the program's server sends it. */
  send(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}

/** The server of the program with the target t1 open, its folder, one state and one file in it. */
function openTarget(): void {
  server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN }));
  server.on('GET /api/restore/folders', json(FOLDERS));
  server.on(`GET ${FOLDER}/states`, json(STATES));
  server.on(`GET ${FOLDER}/states/${STATE_ID}/entries`, json(ENTRIES));
}

beforeEach(() => {
  server = fakeServer();
  globalThis.fetch = server.fetchMock as unknown as typeof fetch;
  server.on('GET /api/state', json(SESSION));
  server.on('GET /api/program/state', json(NOTHING_OPEN));
});

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

function step(code: RunStep['code'], data: RunStep['data'] = {}, level: RunStep['level'] = 'error'): RunStep {
  return { at: '2026-12-01T10:00:00Z', itemName: 'Fotos', level, code, data, detail: null };
}

function runOf(result: RunDetail['result'], steps: RunStep[]): RunDetail {
  return {
    id: 'r1', kind: 'restore', trigger: 'manual', scope: { kind: 'item', itemId: 'i1' }, queuedAt: '2026-12-01T10:00:00Z',
    startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:05:00Z', result, newBytes: 0, itemCount: 1, areas: ['folders'],
    scopeName: 'Fotos', steps,
  };
}

const STARTED = step('restore_started', { mode: 'new_folder', destination: 'C:\\Users\\a\\Downloads', targetName: 'SFTP' }, 'info');
const BOX = programHost({ name: 'u123456.your-storagebox.de', kind: 'storagebox' });

/**
 * Every code the program can answer: each quoted code in the program's server (program/src, without tests) and in the
 * answer to a failed read it shares with the app (server/src/restore/request.ts), and those of the page itself.
 */
function programCodes(): ClientErrorCode[] {
  const known = new Set(Object.keys(t.errors.codes));
  const sources = import.meta.glob<string>(
    ['../../../program/src/*.ts', '!../../../program/src/*.test.ts', '../../../server/src/restore/request.ts'],
    { query: '?raw', import: 'default', eager: true },
  );
  // The files that answer: the server, the guard, the routes, the opening, the place, the folder choice, the restorer.
  expect(Object.keys(sources).map((file) => file.split('/').at(-1))).toEqual(expect.arrayContaining([
    'server.ts', 'guard.ts', 'core.ts', 'restore-routes.ts', 'open-target.ts', 'pc-place.ts', 'pc-browse.ts', 'restorer.ts', 'reading.ts', 'request.ts',
  ]));
  const found = new Set<ClientErrorCode>(['network', 'unknown']);
  for (const text of Object.values(sources)) {
    for (const [, word] of text.matchAll(/'([a-z_]+)'/g)) {
      if (known.has(word!)) found.add(word as ApiErrorCode);
    }
  }
  return [...found].sort();
}

describe('ProgramApp', () => {
  it('shows the restore view without „Stände löschen", „An den alten Platz" and „Entfernte Ordner"', async () => {
    openTarget();
    render(<ProgramApp />);
    expect(await screen.findByRole('heading', { level: 1, name: t.program.title })).toBeInTheDocument();
    expect(screen.getByText(t.program.version('0.3.0'))).toBeInTheDocument();
    const what = await screen.findByRole('combobox', { name: t.restore.what });
    expect(within(what).queryByRole('option', { name: t.restore.former })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' }));
    expect(screen.getByRole('button', { name: t.restore.toFolder })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: t.restore.download })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t.restore.toOriginal })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t.restore.deleteStates })).not.toBeInTheDocument();
    expect(screen.queryByText(t.restore.former)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: t.program.another })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument();
    // Nothing of the app's other pages, and no request for them.
    expect(screen.queryByRole('link', { name: t.restore.log })).not.toBeInTheDocument();
    expect(server.sent.map((one) => one.path).filter((path) => !path.startsWith('/api/restore/') && !path.startsWith('/api/program/') && path !== '/api/state')).toEqual([]);
  });

  it('says how to start again when the page is not connected', async () => {
    server.on('GET /api/state', refusal('not_logged_in', 401));
    render(<ProgramApp />);
    expect(await screen.findByText(t.program.notConnected)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument();

    // No answer at all: the program does not answer; its window may still be open (a retry may do).
    server.on('GET /api/state', () => Promise.reject(new TypeError('Failed to fetch')));
    await userEvent.click(screen.getByRole('button', { name: t.common.retry }));
    await waitFor(() => expect(server.to('GET /api/state')).toHaveLength(2));
    expect(screen.getByText(t.program.notAnswering)).toBeInTheDocument();
    expect(screen.queryByText(t.program.notConnected)).not.toBeInTheDocument();

    // Once it answers, the page is there.
    server.on('GET /api/state', json(SESSION));
    await userEvent.click(screen.getByRole('button', { name: t.common.retry }));
    expect(await screen.findByRole('heading', { name: t.program.where })).toBeInTheDocument();
    expect(screen.queryByText(t.program.notConnected)).not.toBeInTheDocument();
  });

  it('says it is not connected when a read finds the page without its cookie', async () => {
    openTarget();
    server.on('GET /api/restore/folders', refusal('not_logged_in', 401));
    server.on('GET /api/state', refusal('not_logged_in', 401));
    server.fetchMock.mockImplementationOnce(async () => json(SESSION));
    render(<ProgramApp />);
    expect(await screen.findByText(t.program.notConnected)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: t.restore.what })).not.toBeInTheDocument();
  });

  it('locks „Beenden" while a restore runs and says why', async () => {
    openTarget();
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN, restoring: 'r1' }));
    server.on('POST /api/program/quit', new Response(null, { status: 204 }));
    render(<ProgramApp />);
    const quit = await screen.findByRole('button', { name: t.program.quit });
    await waitFor(() => expect(quit).toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByText(t.program.quitBusy)).toBeInTheDocument();
    expect(quit).toHaveAccessibleDescription(t.program.quitBusy);
    await userEvent.click(quit);
    expect(server.to('POST /api/program/quit')).toEqual([]);

    // The server refuses as well, should the page not know yet: the same sentence.
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN }));
    server.on('POST /api/program/quit', refusal('program_busy'));
    const second = render(<ProgramApp />);
    const quitAgain = await within(second.container).findByRole('button', { name: t.program.quit });
    await waitFor(() => expect(quitAgain).not.toHaveAttribute('aria-disabled'));
    await userEvent.click(quitAgain);
    expect(await within(second.container).findByText(t.program.quitBusy)).toBeInTheDocument();
    second.unmount();
  });

  it('says only that the program has ended once it quit', async () => {
    openTarget();
    server.on('POST /api/program/quit', new Response(null, { status: 204 }));
    render(<ProgramApp />);
    const quit = await screen.findByRole('button', { name: t.program.quit });
    await screen.findByRole('combobox', { name: t.restore.what });
    await userEvent.click(quit);
    expect(await screen.findByText(t.program.quitDone)).toBeInTheDocument();
    expect(server.to('POST /api/program/quit')).toHaveLength(1);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(document.body.textContent).toBe(t.program.quitDone);
  });

  it('shows no run of the target before once another is open', async () => {
    openTarget();
    server.on(`POST ${FOLDER}/states/${STATE_ID}/restore`, json({ runId: 'r1' }, 202));
    server.on('GET /api/runs/r1', json(runOf(null, [STARTED])));
    server.on('GET /api/program/browse', json({ root: 'pc', path: '', parent: null, entries: [{ name: 'a', path: 'C:\\a' }] }));
    render(<ProgramApp />);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' }));
    await userEvent.click(screen.getByRole('button', { name: t.restore.toFolder }));
    const dialog = within(await screen.findByRole('dialog', { name: t.restore.newFolder.title }));
    expect(dialog.getByText(/^Wähle einen Ordner auf diesem PC/)).toBeInTheDocument();
    await userEvent.click(await dialog.findByRole('button', { name: 'a' }));
    await userEvent.click(dialog.getByRole('button', { name: t.restore.newFolder.submit }));
    expect(await screen.findByText(t.restore.runningNoPercent('Fotos', 'Lokale Platte'))).toBeInTheDocument();
    expect(server.to(`POST ${FOLDER}/states/${STATE_ID}/restore`).map((one) => one.body)).toEqual([{ paths: [], to: { kind: 'folder', path: 'C:\\a' } }]);

    // Another target: nothing of the first is shown or asked for, from the first render after the opening on.
    await userEvent.click(screen.getByRole('button', { name: t.program.another }));
    const musik: RestoreFolder = { itemId: 'i9', name: 'Musik', path: '/mnt/user/Musik', enabled: false, targets: [{ id: 't2', name: 'USB', kind: 'local', ticked: true }] };
    server.on('POST /api/program/open', async () => {
      server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: { targetId: 't2', name: 'USB', kind: 'local' } }));
      server.on('GET /api/restore/folders', json([musik]));
      server.on('GET /api/restore/targets/t2/folders/i9/states', never());
      return json({ targetId: 't2', name: 'USB', kind: 'local', firstHostKeys: null });
    });
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    await userEvent.type(screen.getByLabelText(t.program.folderPath), 'E:\\backup');
    await userEvent.type(screen.getByLabelText(t.program.secret), 'pw');
    // Every state of the page from the moment the form is gone (the view of the first lies hidden behind the form).
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      if (screen.queryByRole('heading', { name: t.program.where }) === null) seen.push(document.body.textContent ?? '');
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    const before = server.sent.length;
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    const what = await screen.findByRole('combobox', { name: t.restore.what });
    expect([...(what as HTMLSelectElement).options].map((one) => one.textContent)).toEqual(['Musik']);
    observer.disconnect();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((text) => text.includes('Fotos') || text.includes('Lokale Platte') || text.includes('Urlaub.jpg'))).toEqual([]);
    const after = server.sent.slice(before).map((one) => one.path);
    expect(after.filter((path) => path.startsWith('/api/restore/targets/t1/') || path.startsWith('/api/runs/r1'))).toEqual([]);
    expect(after).toContain('/api/restore/targets/t2/folders/i9/states');
  });

  it('says why the program refused the paths in its own words', async () => {
    openTarget();
    server.on('GET /api/program/browse', json({ root: 'pc', path: '', parent: null, entries: [{ name: 'a', path: 'C:\\a' }] }));
    server.on(`POST ${FOLDER}/states/${STATE_ID}/restore`, refusal('invalid_input', 400, { field: 'paths' }));
    render(<ProgramApp />);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' }));
    await userEvent.click(screen.getByRole('button', { name: t.restore.toFolder }));
    const dialog = within(await screen.findByRole('dialog', { name: t.restore.newFolder.title }));
    await userEvent.click(await dialog.findByRole('button', { name: 'a' }));
    await userEvent.click(dialog.getByRole('button', { name: t.restore.newFolder.submit }));
    // One entry was ticked: „höchstens 1000 Einträge" would be false; on Windows a name with \ or too long a list is refused too.
    expect(await dialog.findByText(t.program.restore.pathsTooMany)).toBeInTheDocument();
    expect(dialog.queryByText(t.restore.pathsTooMany)).not.toBeInTheDocument();
  });

  it('says the program does not answer once the event stream breaks and nothing answers', async () => {
    globalThis.EventSource = FakeSource as unknown as typeof EventSource;
    try {
      openTarget();
      render(<ProgramApp />);
      await screen.findByRole('checkbox', { name: 'Urlaub.jpg' });
      const source = FakeSource.all.at(-1)!;
      source.readyState = FakeSource.OPEN;
      source.fire('open');

      // The browser connects again by itself (CONNECTING): while the program answers, the page stays.
      source.readyState = FakeSource.CONNECTING;
      const asked = server.to('GET /api/program/state').length;
      act(() => source.fire('error'));
      await waitFor(() => expect(server.to('GET /api/program/state').length).toBe(asked + 1));
      expect(screen.queryByText(t.program.notConnected)).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Urlaub.jpg' })).toBeInTheDocument();

      // The window of the program was closed: nothing answers any more.
      server.on('GET /api/program/state', () => Promise.reject(new TypeError('Failed to fetch')));
      server.on('GET /api/state', () => Promise.reject(new TypeError('Failed to fetch')));
      act(() => source.fire('error'));
      expect(await screen.findByText(t.program.notAnswering)).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: 'Urlaub.jpg' })).not.toBeInTheDocument();
    } finally {
      delete (globalThis as { EventSource?: unknown }).EventSource;
    }
  });

  it('asks nothing when the event stream breaks after „Beenden", and asks again once the quit was refused', async () => {
    globalThis.EventSource = FakeSource as unknown as typeof EventSource;
    try {
      openTarget();
      let answerQuit!: (answer: Response) => void;
      server.on('POST /api/program/quit', () => new Promise<Response>((resolve) => {
        answerQuit = resolve;
      }));
      render(<ProgramApp />);
      await screen.findByRole('checkbox', { name: 'Urlaub.jpg' });
      const source = FakeSource.all.at(-1)!;
      source.readyState = FakeSource.OPEN;
      source.fire('open');

      // Refused: the page asks again when the stream breaks afterwards.
      await userEvent.click(screen.getByRole('button', { name: t.program.quit }));
      await waitFor(() => expect(server.to('POST /api/program/quit')).toHaveLength(1));
      act(() => answerQuit(refusal('program_busy')));
      expect(await screen.findByText(t.program.quitBusy)).toBeInTheDocument();
      const asked = server.to('GET /api/program/state').length;
      act(() => source.fire('error'));
      await waitFor(() => expect(server.to('GET /api/program/state').length).toBe(asked + 1));

      // The program ends: its server closes the stream before the page has handled the answer (the browser connects
      // again by itself, CONNECTING), and the page closes its stream once it says the program has ended.
      await userEvent.click(screen.getByRole('button', { name: t.program.quit }));
      await waitFor(() => expect(server.to('POST /api/program/quit')).toHaveLength(2));
      const before = server.sent.length;
      source.readyState = FakeSource.CONNECTING;
      act(() => source.fire('error'));
      act(() => answerQuit(new Response(null, { status: 204 })));
      act(() => source.fire('error'));
      expect(await screen.findByText(t.program.quitDone)).toBeInTheDocument();
      // The stream closes when the provider's effect is cleaned up, and React may do that a task after the sentence
      // is on the page (its scheduler yields once a slice of 5 ms is used up: run 49258459402 at GitHub, 14.12.2026).
      await waitFor(() => expect(source.readyState).toBe(FakeSource.CLOSED));
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(server.sent.slice(before)).toEqual([]);
    } finally {
      delete (globalThis as { EventSource?: unknown }).EventSource;
    }
  });

  it('locks „Herunterladen" while a restore from a target over the internet holds its only place, and says why', async () => {
    globalThis.EventSource = FakeSource as unknown as typeof EventSource;
    try {
      const box = { targetId: 't1', name: 'u123456.your-storagebox.de', kind: 'storagebox' as const };
      openTarget();
      server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: box }));
      server.on('GET /api/restore/folders', json([{ ...FOLDERS[0]!, targets: [{ id: 't1', name: box.name, kind: 'storagebox', ticked: true }] }]));
      render(<ProgramApp />);
      await userEvent.click(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' }));
      expect(screen.getByRole('link', { name: t.restore.download })).toHaveAttribute('href');
      const source = FakeSource.all.at(-1)!;
      const live = {
        id: 'r1', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.1, waiting: 0,
        restore: { itemName: 'Fotos', targetName: box.name, doneBytes: 1, totalBytes: 10 },
      };
      act(() => source.send('run', live));
      const busy = t.program.restore.busy(box.name);
      const link = await screen.findByRole('link', { name: t.restore.download });
      await waitFor(() => expect(link).toHaveAttribute('aria-disabled', 'true'));
      expect(link).not.toHaveAttribute('href');
      expect(link).toHaveAccessibleDescription(busy);
      // Free again once the restore has ended.
      act(() => source.send('run', null));
      await waitFor(() => expect(screen.getByRole('link', { name: t.restore.download })).toHaveAttribute('href'));
      expect(screen.queryByText(busy)).not.toBeInTheDocument();
    } finally {
      delete (globalThis as { EventSource?: unknown }).EventSource;
    }
  });

  it('keeps „Herunterladen" from a folder target while a restore runs, as the app does', async () => {
    globalThis.EventSource = FakeSource as unknown as typeof EventSource;
    try {
      openTarget();
      render(<ProgramApp />);
      await userEvent.click(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' }));
      const source = FakeSource.all.at(-1)!;
      act(() => source.send('run', {
        id: 'r1', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.1, waiting: 0,
        restore: { itemName: 'Fotos', targetName: 'Lokale Platte', doneBytes: 1, totalBytes: 10 },
      }));
      await screen.findByText(t.restore.running('Fotos', 'Lokale Platte', '10 %'));
      expect(screen.getByRole('link', { name: t.restore.download })).toHaveAttribute('href');
    } finally {
      delete (globalThis as { EventSource?: unknown }).EventSource;
    }
  });

  it('locks „Anderes Ziel öffnen" while a restore runs and says why', async () => {
    openTarget();
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN, restoring: 'r1' }));
    render(<ProgramApp />);
    const another = await screen.findByRole('button', { name: t.program.another });
    await waitFor(() => expect(another).toHaveAttribute('aria-disabled', 'true'));
    expect(another).toHaveAccessibleDescription(t.program.anotherBusy);
    await userEvent.click(another);
    expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument();
  });

  it('aborts an opening that runs with „Abbrechen" and goes back to the open target', async () => {
    openTarget();
    let signal: AbortSignal | null = null;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (new URL(input, 'http://127.0.0.1:4711').pathname === '/api/program/open') {
        signal = init?.signal ?? null;
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
      }
      return server.fetchMock(input, init);
    }) as typeof fetch;
    render(<ProgramApp />);
    await screen.findByRole('combobox', { name: t.restore.what });
    await userEvent.click(screen.getByRole('button', { name: t.program.another }));
    await userEvent.click(screen.getByRole('radio', { name: t.program.kindFolder }));
    await userEvent.type(screen.getByLabelText(t.program.folderPath), 'E:\\backup');
    await userEvent.type(screen.getByLabelText(t.program.secret), 'pw');
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    expect(await screen.findByRole('button', { name: t.program.opening })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: t.common.cancel }));
    expect(signal!.aborted).toBe(true);
    expect(await screen.findByRole('combobox', { name: t.restore.what })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: t.program.where })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('puts the focus on the heading when the form appears and on the view when it comes back', async () => {
    openTarget();
    render(<ProgramApp />);
    const what = await screen.findByRole('combobox', { name: t.restore.what });
    await userEvent.click(screen.getByRole('button', { name: t.program.another }));
    await waitFor(() => expect(screen.getByRole('heading', { name: t.program.where })).toHaveFocus());
    await userEvent.click(screen.getByRole('button', { name: t.common.cancel }));
    await waitFor(() => expect(what).toHaveFocus());
  });

  it('starts no read by itself when the network comes back', async () => {
    openTarget();
    render(<ProgramApp />);
    await screen.findByRole('checkbox', { name: 'Urlaub.jpg' });
    const before = server.sent.length;
    try {
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
      // Give a refetch every chance to start.
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(server.sent.slice(before)).toEqual([]);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('shows the result of the restore started last after a reload: done, or failed with its lines', async () => {
    openTarget();
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN, lastRun: 'r1' }));
    server.on('GET /api/runs/r1', json(runOf('ok', [STARTED, step('restore_done', { files: 3, destination: 'C:\\Neu', skipped: 0 }, 'info')])));
    let view = render(<ProgramApp />);
    expect(await screen.findByText(t.restore.done(3, 'C:\\Neu', 0))).toBeInTheDocument();
    view.unmount();

    server.on('GET /api/runs/r1', json(runOf('error', [STARTED, step('restore_place_refused', { destination: 'C:\\Users\\a\\Downloads' })])));
    view = render(<ProgramApp />);
    expect(await screen.findByText(t.program.restore.placeRefused('C:\\Users\\a\\Downloads'))).toBeInTheDocument();
    expect(screen.getByText(t.program.restore.failed)).toBeInTheDocument();
    view.unmount();

    // One that still runs: followed with its names from the run.
    server.on('GET /api/runs/r1', json({ ...runOf(null, [STARTED]), finishedAt: null }));
    view = render(<ProgramApp />);
    expect(await screen.findByText(t.restore.runningNoPercent('Fotos', 'Lokale Platte'))).toBeInTheDocument();
    view.unmount();

    // None ran: nothing is asked for.
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN }));
    const before = server.to('GET /api/runs/r1').length;
    render(<ProgramApp />);
    await screen.findByRole('checkbox', { name: 'Urlaub.jpg' });
    expect(server.to('GET /api/runs/r1')).toHaveLength(before);
  });

  it('replaces the last run shown by a new restore', async () => {
    openTarget();
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN, lastRun: 'r1' }));
    server.on('GET /api/runs/r1', json(runOf('ok', [STARTED, step('restore_done', { files: 3, destination: 'C:\\Neu', skipped: 0 }, 'info')])));
    server.on(`POST ${FOLDER}/states/${STATE_ID}/restore`, json({ runId: 'r2' }, 202));
    server.on('GET /api/runs/r2', json(runOf(null, [STARTED])));
    server.on('GET /api/program/browse', json({ root: 'pc', path: '', parent: null, entries: [{ name: 'a', path: 'C:\\a' }] }));
    render(<ProgramApp />);
    expect(await screen.findByText(t.restore.done(3, 'C:\\Neu', 0))).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' }));
    await userEvent.click(screen.getByRole('button', { name: t.restore.toFolder }));
    const dialog = within(await screen.findByRole('dialog', { name: t.restore.newFolder.title }));
    await userEvent.click(await dialog.findByRole('button', { name: 'a' }));
    await userEvent.click(dialog.getByRole('button', { name: t.restore.newFolder.submit }));
    expect(await screen.findByText(t.restore.runningNoPercent('Fotos', 'Lokale Platte'))).toBeInTheDocument();
    expect(screen.queryByText(t.restore.done(3, 'C:\\Neu', 0))).not.toBeInTheDocument();
  });

  it('says so when the opened target holds no state of a folder', async () => {
    openTarget();
    server.on('GET /api/restore/folders', json([]));
    render(<ProgramApp />);
    expect(await screen.findByText(
      'In diesem Ziel liegt kein Stand eines Ordners, eines Containers oder einer VM. Das Programm zeigt, was die App dorthin gesichert hat; ein erstes Hochladen, das nie fertig wurde, hinterlässt keinen Stand. Mit „Anderes Ziel öffnen“ öffnest du ein anderes Ziel.',
    )).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: t.restore.what })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: t.program.another })).toBeInTheDocument();
  });

  it('reads from the program on 127.0.0.1 also while the browser thinks it is offline', async () => {
    openTarget();
    server.on(`GET ${FOLDER}/states/${STATE_ID}/entries`, (request) => json(
      request.query.get('path') === '/'
        ? { path: '/', entries: [{ name: 'Urlaub', type: 'dir', size: null, mtime: null }], total: 1, truncated: false }
        : { path: '/Urlaub', entries: [{ name: 'Strand.jpg', type: 'file', size: 1, mtime: null }], total: 1, truncated: false },
    ));
    render(<ProgramApp />);
    const into = await screen.findByRole('button', { name: 'Urlaub' });
    try {
      act(() => onlineManager.setOnline(false));
      await userEvent.click(into);
      expect(await screen.findByRole('checkbox', { name: 'Strand.jpg' })).toBeInTheDocument();
      expect(server.to(`GET ${FOLDER}/states/${STATE_ID}/entries`).map((one) => one.query.get('path'))).toEqual(['/', '/Urlaub']);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('goes back to the open target from „Anderes Ziel öffnen"', async () => {
    openTarget();
    render(<ProgramApp />);
    await screen.findByRole('combobox', { name: t.restore.what });
    await userEvent.click(screen.getByRole('button', { name: t.program.another }));
    expect(screen.getByRole('heading', { name: t.program.where })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: t.restore.what })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: t.common.cancel }));
    expect(screen.getByRole('combobox', { name: t.restore.what })).toBeInTheDocument();
    // The view kept what it had: the folders were read once.
    expect(server.to('GET /api/restore/folders')).toHaveLength(1);
  });

  it('says no sentence of the app in the program', async () => {
    const shown: string[] = [];
    const look = (where: string) => shown.push(`${where}: ${document.body.textContent ?? ''}`);

    // Every code the program can answer, in each place a code becomes a sentence.
    const codes = programCodes();
    const named: ClientErrorCode[] = [
      'invalid_input', 'not_logged_in', 'missing_request_header', 'host_not_allowed', 'not_found', 'internal_error', 'path_not_found',
      'path_not_allowed', 'folder_in_target', 'remote_unreachable', 'target_auth_failed', 'target_host_key_changed', 'target_wrong_password',
      'timed_out', 'target_unreachable', 'target_timed_out', 'target_busy', 'state_not_found', 'state_path_not_found', 'state_unsupported',
      'search_too_short', 'program_not_open', 'program_other_target', 'program_not_a_target', 'program_no_keyscan', 'program_busy', 'network', 'unknown',
      'signin_port_busy', 'signin_failed', 'signin_code_refused', 'signin_not_found', 'signin_timed_out', 'onedrive_no_drive',
    ];
    // The list of the brief is in what the code answers: it is not hand-picked.
    expect(codes).toEqual(expect.arrayContaining(named));
    for (const code of [...codes, 'a_code_of_a_newer_program' as ClientErrorCode]) {
      const failure = new ApiFailure(409, code);
      shown.push(
        `${code}: ${BOX.errorText(code)}`,
        `${code} (Lesen): ${targetFailureText(failure, 'u123456.your-storagebox.de', 'read', BOX)}`,
        `${code} (Dialog): ${targetFailureText(failure, 'u123456.your-storagebox.de', 'dialog', BOX)}`,
        `${code} (Ordner des PCs): ${PC_FOLDERS.errorText!(code)}`,
      );
    }
    // Every text of the views, plain and made by a function, but those only the app reaches.
    expect(BOX.log).toBe('inline');
    const APP_ONLY = new Set([
      // A cancel at the old place: the program restores only into a new folder (mode new_folder).
      'cancelledOriginal',
      // The link to the log: the program's host says inline.
      'log',
      // The preview of the old place changed before a replace: the program never restores to the old place.
      'previewChanged',
      // The dialog „An den alten Platz": the program's view gets no pickAction.
      'original',
      // A path left out for a link or a change of kind, found by the walk of the old place (restore-job.ts, walk); the
      // program's narrowing names only case, name, too_many or too_large (NarrowSkipReason), which have sentences of their own.
      'pathSkipped', 'pathsSkippedMore',
      // VMs (Etappe 5): the page of a VM state and the dialog „Ganze VM zurückspielen“; the program plays no whole VM back.
      'vm', 'vmWhole',
    ]);
    /** Where the program speaks of the app itself, which wrote the target: true in the program, and the only such place. */
    const OF_THE_APP = new Map([['noFolders', 'was die App dorthin gesichert hat']]);
    /** Etappe 8 (Design 5.7): the program shows containers too; these sentences name them, and only them. */
    const OF_CONTAINERS = new Set(['noFolders', 'containerDone']);
    for (const [key, text] of textsOf(BOX.texts, '')) {
      const ofTheApp = OF_THE_APP.get(key);
      if (ofTheApp !== undefined) expect(text).toContain(ofTheApp);
      const said = ofTheApp === undefined ? text : text.replace(ofTheApp, '');
      if (!APP_ONLY.has(key) && !APP_ONLY.has(key.split('.')[0]!)) shown.push(`${key}: ${OF_CONTAINERS.has(key) ? said.replace(/\bContainers?\b/g, '') : said}`);
    }

    // The results of a restore.
    const results: RunDetail[] = [
      runOf('ok', [STARTED, step('restore_done', { files: 3, destination: 'C:\\Neu', skipped: 0 }, 'info')]),
      runOf('warning', [STARTED, step('restore_path_skipped', { path: '/a:b', why: 'name', type: 'file' }, 'warning'), step('restore_done', { files: 2, destination: 'C:\\Neu', skipped: 0 }, 'info')]),
      runOf('warning', [STARTED, step('restore_file_failed', { path: '/x' }, 'warning'), step('restore_incomplete', { files: 2, destination: 'C:\\Neu', skipped: 1, failed: 1 }, 'warning')]),
      runOf('warning', [STARTED, step('restore_file_failed', { path: '/x' }, 'warning')]),
      runOf('cancelled', [STARTED, step('cancelled', { destination: 'C:\\Neu' }, 'warning')]),
      runOf('cancelled', [STARTED, step('cancelled', {}, 'warning')]),
      runOf('error', [STARTED, step('restore_folder_exists', { destination: 'C:\\a' })]),
      runOf('error', [STARTED, step('restore_verify_failed', { destination: 'C:\\Neu' })]),
      ...(Object.keys(t.log.reasons) as FailureReason[]).map((reason) =>
        runOf('error', [STARTED, step('restore_failed', { reason, destination: 'C:\\Neu', targetName: 'SFTP' })])),
    ];
    for (const run of results) shown.push(...outcomeOf(run, BOX));

    // The page in its states: loading, list, failures, the dialog with a failure, a result, the opening with a failure.
    openTarget();
    server.on('GET /api/restore/folders', never());
    let view = render(<ProgramApp />);
    await screen.findByText(t.restore.openingHere);
    look('lädt');
    view.unmount();

    server.on('GET /api/restore/folders', refusal('target_busy', 409, { targetName: 'Lokale Platte' }));
    view = render(<ProgramApp />);
    await screen.findByText(t.program.errors.target_busy);
    look('besetzt');
    view.unmount();

    server.on('GET /api/restore/folders', json(FOLDERS));
    server.on(`GET ${FOLDER}/states`, refusal('target_unreachable', 409, { targetName: 'Lokale Platte' }));
    view = render(<ProgramApp />);
    await screen.findByText(t.program.restore.unreachable('Lokale Platte'));
    look('nicht erreichbar');
    view.unmount();

    openTarget();
    server.on('GET /api/program/browse', (request) =>
      request.query.get('path') === null
        ? json({ root: 'pc', path: '', parent: null, entries: [{ name: 'a', path: 'C:\\a' }, { name: 'kaputt', path: 'C:\\kaputt' }] })
        : refusal('internal_error', 500));
    server.on(`POST ${FOLDER}/states/${STATE_ID}/restore`, refusal('path_not_allowed', 400));
    view = render(<ProgramApp />);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' }));
    look('Liste');
    await userEvent.click(screen.getByRole('button', { name: t.restore.toFolder }));
    const dialog = within(await screen.findByRole('dialog', { name: t.restore.newFolder.title }));
    await userEvent.click(await dialog.findByRole('button', { name: 'kaputt' }));
    await dialog.findByText(t.program.errors.internal_error);
    look('Dialog, Ordner des PCs');
    await userEvent.click(dialog.getByRole('button', { name: t.folderPicker.roots.pc }));
    await userEvent.click(await dialog.findByRole('button', { name: 'a' }));
    await userEvent.click(dialog.getByRole('button', { name: t.restore.newFolder.submit }));
    await dialog.findByText(t.program.errors.path_not_allowed);
    look('Dialog, Zurückholen');

    server.on(`POST ${FOLDER}/states/${STATE_ID}/restore`, json({ runId: 'r1' }, 202));
    server.on('GET /api/runs/r1', json(runOf('error', [STARTED, step('restore_failed', { reason: 'other', destination: 'C:\\a\\Fotos', targetName: 'Lokale Platte' })])));
    await userEvent.click(dialog.getByRole('button', { name: t.restore.newFolder.submit }));
    await screen.findByText(t.program.restore.failedWhy.other);
    look('Ergebnis');
    view.unmount();

    server.on('GET /api/program/state', json(NOTHING_OPEN));
    server.on('POST /api/program/open', refusal('program_no_keyscan'));
    view = render(<ProgramApp />);
    await userEvent.type(await screen.findByLabelText(t.program.host), 'sftp.example.org');
    // Every field the opening needs (an empty one is named before anything is sent).
    await userEvent.type(screen.getByLabelText(t.program.user), 'besitzer');
    await userEvent.type(screen.getByLabelText(t.program.folder), 'backups');
    await userEvent.type(screen.getByLabelText(t.program.password), 'pw');
    await userEvent.type(screen.getByLabelText(t.program.secret), 'pw');
    await userEvent.click(screen.getByRole('button', { name: t.program.open }));
    await screen.findByText(t.errors.codes.program_no_keyscan);
    look('Öffnen');
    view.unmount();

    expect(shown.filter((text) => APP_WORDS.test(text))).toEqual([]);
  });
});

describe('the result of a restore in the program', () => {
  /** The sentences of the lines, each on its own: none may stand twice. */
  const sentences = (lines: string[]) => lines.flatMap((line) => line.split(/(?<=[.:?])\s+/));

  /** What restoreJob can end with in the program, as steps after restore_started (restore-job.ts). */
  const reasons = Object.keys(t.log.reasons) as FailureReason[];
  const F = t.program.restore.failed;
  /** Each with the sentence it must begin with. */
  const endings: [string, RunDetail, string][] = [
    ['host key', runOf('error', [STARTED, step('host_key_changed', { targetName: 'SFTP', targetKind: 'sftp' })]), F],
    ['another target', runOf('error', [STARTED, step('target_unreachable', { targetName: 'SFTP', targetKind: 'sftp', otherTarget: 1 })]), F],
    ['unreachable', runOf('error', [STARTED, step('target_unreachable', { targetName: 'SFTP', targetKind: 'sftp' })]), F],
    ['check timed out', runOf('error', [STARTED, step('target_unreachable', { targetName: 'SFTP', targetKind: 'sftp', reason: 'timed_out', limitSeconds: 60 })]), F],
    ['place refused', runOf('error', [STARTED, step('restore_place_refused', { destination: 'C:\\Users\\a\\Downloads' })]), F],
    ['place timed out', runOf('error', [STARTED, step('restore_failed', { reason: 'timed_out', limitSeconds: 30, targetName: 'SFTP', place: 1, destination: 'C:\\Neu' })]), F],
    ['place timed out before the folder', runOf('error', [STARTED, step('restore_failed', { reason: 'timed_out', limitSeconds: 30, targetName: 'SFTP', place: 1 })]), F],
    ...reasons.map((reason): [string, RunDetail, string] => [`restic: ${reason}`, runOf('error', [STARTED, step('restore_failed', { reason, targetName: 'SFTP', destination: 'C:\\Neu' })]), F]),
    ...reasons.map((reason): [string, RunDetail, string] => [`no folder: ${reason}`, runOf('error', [STARTED, step('restore_failed', { reason, targetName: 'SFTP' })]), F]),
    // The new folder could not be made: no right to write there, a read-only or full disk (restore-job.ts, noWrite).
    ['no write access', runOf('error', [STARTED, step('restore_failed', { reason: 'other', targetName: 'SFTP', noWrite: 1, parent: 'C:\\Programme' })]), F],
    ['narrowing timed out', runOf('warning', [STARTED, step('restore_failed', { reason: 'timed_out', targetName: 'SFTP' }, 'warning')]), F],
    ['narrowing failed', runOf('warning', [STARTED, step('restore_failed', { reason: 'other', targetName: 'SFTP' }, 'warning')]), F],
    // Not from restoreJob, but the page reads what it gets: a warning with only such a line still says that it failed.
    ['warning with a host key line', runOf('warning', [STARTED, step('host_key_changed', { targetName: 'SFTP' })]), F],
    ['warning with an unreachable line', runOf('warning', [STARTED, step('target_unreachable', { targetName: 'SFTP' })]), F],
    // And lines together that one run does not write: still no sentence twice, and the general one first.
    ['unreachable and a reason', runOf('error', [STARTED, step('target_unreachable', { targetName: 'SFTP' }), step('restore_failed', { reason: 'timed_out', targetName: 'SFTP', destination: 'C:\\Neu' })]), F],
    ['another target and a reason', runOf('error', [STARTED, step('target_unreachable', { targetName: 'SFTP', otherTarget: 1 }), step('restore_failed', { reason: 'target_full', targetName: 'SFTP' })]), F],
    // Ended without a failure: interrupted (the program was ended), cancelled, the check found differences.
    ['interrupted after the folder', runOf('interrupted', [STARTED, step('interrupted', { destination: 'C:\\Neu' }, 'warning')]), t.program.restore.interrupted('C:\\Neu')],
    ['interrupted before the folder', runOf('interrupted', [STARTED, step('interrupted', {}, 'warning')]), t.program.restore.interruptedNothing],
    ['cancelled after the folder', runOf('cancelled', [STARTED, step('cancelled', { destination: 'C:\\Neu' }, 'warning')]), t.program.restore.cancelledIn('C:\\Neu')],
    ['cancelled before the folder', runOf('cancelled', [STARTED, step('cancelled', {}, 'warning')]), t.log.restoreRun.cancelledNothing],
    ['check failed', runOf('error', [STARTED, step('restore_verify_failed', { destination: 'C:\\Neu' })]), t.restore.verifyFailed],
  ];

  it.each(endings)('says how it ended first, then why, each sentence once: %s', (_name, run, first) => {
    const lines = outcomeOf(run, BOX);
    expect(lines[0]).toBe(first);
    expect(lines.slice(1)).not.toContain(first);
    const all = sentences(lines);
    expect(all.length).toBe(new Set(all).size);
    // Nothing written and something written are never said together.
    const nothing = lines.some((line) => /nichts zurückgeholt|nichts geschrieben/.test(line));
    expect(nothing && lines.some((line) => line.startsWith('Was schon zurückgeholt war'))).toBe(false);
    for (const line of lines) expect(line).not.toMatch(APP_WORDS);
  });

  it('reads each combination as a whole', () => {
    const read = (run: RunDetail) => outcomeOf(run, BOX).join(' ');
    const name = (wanted: string) => endings.find(([one]) => one === wanted)![1];
    expect(read(name('host key'))).toBe(`${t.program.restore.failed} ${t.program.restore.hostKeyChanged}`);
    expect(read(name('another target'))).toBe(`${t.program.restore.failed} ${t.program.restore.otherTarget}`);
    expect(read(name('unreachable'))).toBe(`${t.program.restore.failed} ${t.program.restore.unreachableLater('SFTP')}`);
    expect(read(name('check timed out'))).toBe(`${t.program.restore.failed} ${t.restore.timedOut('SFTP')}`);
    expect(read(name('place refused'))).toBe(`${t.program.restore.failed} ${t.program.restore.placeRefused('C:\\Users\\a\\Downloads')}`);
    // The folder made for it is empty: no line says that something restored lies there.
    expect(read(name('place timed out'))).toBe(`${t.program.restore.failed} ${t.program.restore.placeTimedOut}`);
    expect(read(name('restic: target_full'))).toBe(
      `${t.program.restore.failed} ${t.log.restoreRun.written('C:\\Neu')} ${t.program.restore.failedWhy.target_full}`,
    );
    // In place of the line that the reason is not known: why, that nothing was restored, and what to do.
    expect(read(name('no write access'))).toBe(
      `${t.program.restore.failed} In C:\\Programme kann das Programm keinen Ordner anlegen: Es darf dort nicht schreiben, oder der Datenträger ist schreibgeschützt oder voll. Es wurde nichts zurückgeholt. Wähle einen anderen Ordner.`,
    );
    expect(read(name('no folder: wrong_password'))).toBe(`${t.program.restore.failed} ${t.program.restore.failedWhy.wrong_password}`);
    // The check of the names before restic: nothing was made, and what to do.
    expect(read(name('narrowing timed out'))).toBe(
      `${t.program.restore.failed} ${t.program.restore.failedWhy.timed_out} Es wurde nichts zurückgeholt. Versuch es noch einmal; bei einem sehr großen Ordner wähle Unterordner.`,
    );
    // Nothing reached the text window here: no sentence points there.
    expect(read(name('narrowing failed'))).toBe(
      `${t.program.restore.failed} Es wurde nichts zurückgeholt. Versuch es noch einmal; bei einem sehr großen Ordner wähle Unterordner.`,
    );
    expect(read(name('warning with a host key line'))).toBe(`${t.program.restore.failed} ${t.program.restore.hostKeyChanged}`);
    // restic ran, and only its check of the files on this PC can end it so: not the target.
    expect(read(name('restic: timed_out'))).toBe(
      `${t.program.restore.failed} ${t.log.restoreRun.written('C:\\Neu')} ${t.program.restore.verifyTimedOut}`,
    );
    expect(read(name('interrupted after the folder'))).toBe(t.program.restore.interrupted('C:\\Neu'));
    expect(read(name('interrupted before the folder'))).toBe(t.program.restore.interruptedNothing);
    // The dialog said the folder's name would stand here.
    expect(read(name('cancelled after the folder'))).toBe(t.program.restore.cancelledIn('C:\\Neu'));
    expect(read(name('check failed'))).toBe(`${t.restore.verifyFailed} ${t.program.restore.verifyFailedIn('C:\\Neu')}`);
  });

  it('keeps the order: the general sentence, where something lies, what was left out, then why', () => {
    const run = runOf('error', [
      STARTED,
      step('restore_path_skipped', { path: '/a:b', why: 'name', type: 'file' }, 'warning'),
      step('target_unreachable', { targetName: 'SFTP' }),
      step('restore_failed', { reason: 'stalled', targetName: 'SFTP', destination: 'C:\\Neu' }),
    ]);
    expect(outcomeOf(run, BOX)).toEqual([
      t.program.restore.failed,
      t.log.restoreRun.written('C:\\Neu'),
      t.restore.pathSkippedNameFile('a:b'),
      t.program.restore.unreachableLater('SFTP'),
      t.program.restore.failedWhy.stalled,
    ]);
    // A warning whose paths were all left out says only that: those lines tell what became of it.
    const left = outcomeOf(runOf('warning', [STARTED, step('restore_path_skipped', { path: '/a:b', why: 'name', type: 'file' }, 'warning')]), BOX);
    expect(left).toEqual([t.restore.pathSkippedNameFile('a:b')]);
  });

  it('names the files that failed under a warning and says they stand below', () => {
    const lines = outcomeOf(runOf('warning', [
      STARTED,
      step('restore_file_failed', { path: '/x' }, 'warning'),
      step('restore_more_failed', { count: 2 }, 'warning'),
      step('restore_incomplete', { files: 4, destination: 'C:\\Neu', skipped: 0, failed: 3 }, 'warning'),
    ]), BOX);
    expect(lines).toEqual([
      t.program.restore.doneIncomplete(4, 'C:\\Neu', 0, 3),
      t.log.steps.restore_file_failed('/x'),
      t.log.steps.restore_more_failed(2),
    ]);
  });

  it('says that only the first 20 of more than 20 files that failed stand below', () => {
    const failed = Array.from({ length: 20 }, (_, i) => step('restore_file_failed', { path: `/x${i}` }, 'warning'));
    const incomplete = outcomeOf(runOf('warning', [
      STARTED, ...failed, step('restore_more_failed', { count: 280 }, 'warning'),
      step('restore_incomplete', { files: 4, destination: 'C:\\Neu', skipped: 0, failed: 300 }, 'warning'),
    ]), BOX);
    expect(incomplete[0]).toBe('Fertig mit Warnung: 4 Dateien nach C:\\Neu zurückgeholt. 300 Dateien ließen sich nicht schreiben; die ersten 20 stehen unten.');
    const warning = outcomeOf(runOf('warning', [STARTED, ...failed, step('restore_more_failed', { count: 1 }, 'warning')]), BOX);
    expect(warning[0]).toBe('Fertig mit Warnung: 21 Dateien ließen sich nicht schreiben; die ersten 20 stehen unten.');
    // Up to 20: all of them stand below.
    expect(t.program.restore.doneWarning(20)).toBe('Fertig mit Warnung: 20 Dateien ließen sich nicht schreiben. Sie stehen unten.');
    expect(t.program.restore.doneIncomplete(1, 'C:\\Neu', 0, 20)).toBe('Fertig mit Warnung: 1 Datei nach C:\\Neu zurückgeholt. 20 Dateien ließen sich nicht schreiben; sie stehen unten.');
  });
});

describe('programHost', () => {
  it.each(['storagebox', 'sftp', 'onedrive'] as const)('says the first list takes minutes and locks the download during a restore for %s', (kind) => {
    const host = programHost({ name: 'Mein Ziel', kind });
    expect(host.loadingFolders).toBe(t.program.restore.opening('Mein Ziel'));
    expect(host.loadingFolders).toContain('Mein Ziel wird geöffnet');
    expect(host.loadingFolders).not.toMatch(/Server|Adresse|Port/);
    expect(host.downloadLockedWhileRestoring).toBe(true);
  });

  it.each(['local', 'usb', 'nas'] as const)('says nothing of waiting and locks nothing for %s', (kind) => {
    const host = programHost({ name: 'Platte', kind });
    expect(host.loadingFolders).toBeNull();
    expect(host.downloadLockedWhileRestoring).toBe(false);
  });
});

describe('ProgramApp in the window of the program', () => {
  type WithChrome = { chrome?: unknown };
  const live = {
    id: 'r1', itemName: null, itemIndex: 1, itemCount: 1, percent: 0.1, waiting: 0,
    restore: { itemName: 'Fotos', targetName: 'Lokale Platte', doneBytes: 1, totalBytes: 10 },
  };

  afterEach(() => {
    delete (globalThis as WithChrome).chrome;
    delete (globalThis as { EventSource?: unknown }).EventSource;
  });

  it('tells the window zurueckholen:an when a restore begins and zurueckholen:aus when it ends', async () => {
    const postMessage = vi.fn();
    (globalThis as WithChrome).chrome = { webview: { postMessage } };
    globalThis.EventSource = FakeSource as unknown as typeof EventSource;
    openTarget();
    render(<ProgramApp />);
    await screen.findByRole('checkbox', { name: 'Urlaub.jpg' });
    expect(postMessage.mock.calls).toEqual([['zurueckholen:aus']]);
    const source = FakeSource.all.at(-1)!;
    act(() => source.send('run', live));
    await waitFor(() => expect(postMessage.mock.calls).toEqual([['zurueckholen:aus'], ['zurueckholen:an']]));
    act(() => source.send('run', null));
    await waitFor(() => expect(postMessage.mock.calls).toEqual([['zurueckholen:aus'], ['zurueckholen:an'], ['zurueckholen:aus']]));
  });

  it('tells the window the first value once', async () => {
    const postMessage = vi.fn();
    (globalThis as WithChrome).chrome = { webview: { postMessage } };
    openTarget();
    // A restore that already runs when the page opens: the first value is „an", and it is told once.
    server.on('GET /api/program/state', json({ ...NOTHING_OPEN, open: OPEN, restoring: 'r1' }));
    render(<ProgramApp />);
    await screen.findByRole('checkbox', { name: 'Urlaub.jpg' });
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(postMessage.mock.calls).toEqual([['zurueckholen:an']]);
  });

  it('tells nothing and throws nothing outside the window', async () => {
    openTarget();
    render(<ProgramApp />);
    expect(await screen.findByRole('checkbox', { name: 'Urlaub.jpg' })).toBeInTheDocument();
  });

  it('in the window it says notAnsweringWindow, else notAnswering', async () => {
    server.on('GET /api/state', () => Promise.reject(new TypeError('Failed to fetch')));
    const outside = render(<ProgramApp />);
    expect(await screen.findByText(t.program.notAnswering)).toBeInTheDocument();
    expect(screen.queryByText(t.program.notAnsweringWindow)).not.toBeInTheDocument();
    outside.unmount();

    (globalThis as WithChrome).chrome = { webview: { postMessage: vi.fn() } };
    render(<ProgramApp />);
    expect(await screen.findByText(t.program.notAnsweringWindow)).toBeInTheDocument();
    expect(screen.queryByText(t.program.notAnswering)).not.toBeInTheDocument();
  });

  it('the h1 is there but visually hidden', async () => {
    openTarget();
    render(<ProgramApp />);
    const heading = await screen.findByRole('heading', { level: 1, name: t.program.title });
    expect(heading).toHaveClass('pg-title', 'ov-visually-hidden');
    expect(document.querySelector('.pg-mark')).toBeNull();
    // „Beenden" is a text button.
    expect(screen.getByRole('button', { name: t.program.quit })).toHaveClass('sb-btn-text');
  });
});
