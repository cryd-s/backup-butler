import type { GoogleClientView } from '@api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGoogleClient, saveGoogleClient } from '../api.ts';
import { googleWay, t } from '../strings.ts';
import { GOOGLE_STEP_KEY, GOOGLE_STEPS_KEY, GoogleWay } from './GoogleWay.tsx';

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  getGoogleClient: vi.fn(),
  saveGoogleClient: vi.fn(),
  removeGoogleClient: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const way = t.googleWay;
const access = t.googleAccess;
/** Made up, shaped like Google's but shorter on purpose. */
const CLIENT_ID = '111111111111-madeupclientidforthetests1.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-MadeUp-Secret-0004';

let client: QueryClient;

function open(layout: 'page' | 'compact' = 'page') {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <main>
          <GoogleWay layout={layout} />
        </main>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The selectors of every rule of the app's sheets (any width) that hides the element or an ancestor; jsdom applies none. */
function hidingRules(element: Element): string[] {
  const dir = join(import.meta.dirname, '../styles');
  const found: string[] = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.css'))) {
    const css = readFileSync(join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/display:\s*none|visibility:\s*hidden/.test(body!)) continue;
      for (const selector of selectors!.split(',').map((one) => one.trim())) {
        if (selector.includes('::') || selector.startsWith('@')) continue;
        if (element.closest(selector) !== null) found.push(selector);
      }
    }
  }
  return found;
}

const track = () => screen.getByRole('list', { name: way.track });
const stations = () => within(track()).getAllByRole('button');
const station = (n: number, done = false) =>
  within(track()).getByRole('button', { name: way.station(n, way.stations[n - 1]!, done) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getGoogleClient).mockResolvedValue({ clientId: null });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  client.clear();
});

describe('GoogleWay', () => {
  it('the track is a list named Die vier Schritte with four buttons; the current one has aria-current step', async () => {
    open();
    await screen.findByRole('list', { name: way.track });
    expect(track().tagName).toBe('OL');
    expect(within(track()).getAllByRole('listitem')).toHaveLength(4);
    expect(stations()).toHaveLength(4);
    expect(stations().map((button) => button.getAttribute('aria-current'))).toEqual(['step', null, null, null]);
    await userEvent.click(station(4));
    expect(station(4)).toHaveAttribute('aria-current', 'step');
    expect(stations().filter((button) => button.hasAttribute('aria-current'))).toHaveLength(1);
  });

  it('a station is named station(n, label, done); every station is a button reachable with Tab', async () => {
    localStorage.setItem(GOOGLE_STEPS_KEY, '[3]');
    open();
    await screen.findByRole('list', { name: way.track });
    expect(stations().map((button) => button.getAttribute('aria-label'))).toEqual([
      '1. Projekt anlegen', '2. Zugang anlegen', '3. Drive einschalten, erledigt', '4. Datei wählen',
    ]);
    // The track comes first on the page: four presses of Tab reach the four stations one by one.
    for (const button of stations()) {
      await userEvent.tab();
      expect(button).toHaveFocus();
    }
    // Enter on a station shows its step.
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: googleWay[3]!.heading })).toBeInTheDocument();
  });

  it('Weiter marks the step done, shows the next and puts the focus on its h2; Zurück marks nothing', async () => {
    open();
    expect(await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: way.next }));
    const second = screen.getByRole('heading', { level: 2, name: googleWay[1]!.heading });
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute('tabindex', '-1');
    expect(screen.queryByRole('heading', { name: googleWay[0]!.heading })).not.toBeInTheDocument();
    expect(station(1, true)).toBeInTheDocument();
    expect(station(2)).toHaveAttribute('aria-current', 'step');

    await userEvent.click(screen.getByRole('button', { name: way.prev }));
    expect(screen.getByRole('heading', { level: 2, name: googleWay[0]!.heading })).toHaveFocus();
    // Zurück marks nothing: step 2 is not done.
    expect(station(2)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(GOOGLE_STEPS_KEY)!)).toEqual([1]);

    // A station shows its step and the focus goes to its heading too.
    await userEvent.click(station(3));
    expect(screen.getByRole('heading', { level: 2, name: googleWay[2]!.heading })).toHaveFocus();
    expect(screen.getAllByRole('heading')).toHaveLength(1);
  });

  it('step 1 has no Zurück, step 4 no Weiter', async () => {
    open();
    await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading });
    expect(screen.queryByRole('button', { name: way.prev })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: way.next })).toBeInTheDocument();
    await userEvent.click(station(4));
    expect(screen.getByRole('button', { name: way.prev })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: way.next })).not.toBeInTheDocument();
    for (const n of [2, 3]) {
      await userEvent.click(station(n));
      expect(screen.getByRole('button', { name: way.prev })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: way.next })).toBeInTheDocument();
    }
  });

  it('the shown step is kept in ub-google-step and the done ones in ub-google-steps, numbers only', async () => {
    const view = open();
    await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading });
    await userEvent.click(screen.getByRole('button', { name: way.next }));
    await userEvent.click(screen.getByRole('button', { name: way.next }));
    expect(localStorage.getItem(GOOGLE_STEP_KEY)).toBe('3');
    expect(localStorage.getItem(GOOGLE_STEPS_KEY)).toBe('[1,2]');
    expect(GOOGLE_STEP_KEY).toBe('ub-google-step');
    expect(GOOGLE_STEPS_KEY).toBe('ub-google-steps');

    // After a new load of the page the step and the ticks stand.
    view.unmount();
    client.clear();
    const again = open();
    expect(await screen.findByRole('heading', { level: 2, name: googleWay[2]!.heading })).toBeInTheDocument();
    expect(station(1, true)).toBeInTheDocument();
    expect(station(2, true)).toBeInTheDocument();
    expect(station(3)).toHaveAttribute('aria-current', 'step');
    // Only these two keys, and only numbers in them.
    expect(Object.keys(localStorage).sort()).toEqual([GOOGLE_STEP_KEY, GOOGLE_STEPS_KEY]);
    for (const value of Object.values(localStorage)) expect(value).toMatch(/^(\d|\[(\d(,\d)*)?\])$/);

    // Something else under the keys is not believed: step 1, nothing done.
    again.unmount();
    client.clear();
    localStorage.setItem(GOOGLE_STEP_KEY, 'neun');
    localStorage.setItem(GOOGLE_STEPS_KEY, '["x", 12, 2]');
    open();
    expect(await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading })).toBeInTheDocument();
    expect(station(2, true)).toBeInTheDocument();
  });

  it('a step shows stepOf, heading, the numbered clicks, copy with Kopieren, hint, and the external link only with url', async () => {
    open();
    await screen.findByRole('heading', { level: 2, name: googleWay[0]!.heading });
    for (const [index, step] of googleWay.entries()) {
      const n = index + 1;
      await userEvent.click(station(n));
      expect(screen.getByText(way.stepOf(n, 4))).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: step.heading })).toBeInTheDocument();
      // The clicks: an ordered list, one item per click, its number in front.
      const list = document.querySelector<HTMLElement>('ol.gw-clicks')!;
      const items = within(list).getAllByRole('listitem');
      expect(items.map((item) => item.textContent)).toEqual(step.clicks.map((click, at) => `${at + 1}${click}`));
      if (step.copy === null) {
        expect(screen.queryByText(way.copyLabel)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: access.copy })).not.toBeInTheDocument();
      } else {
        expect(screen.getByText(way.copyLabel)).toBeInTheDocument();
        expect(screen.getByText(step.copy, { selector: 'code' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: access.copy })).toBeInTheDocument();
      }
      if (step.hint === null) expect(document.querySelector('.gw-hint')).toBeNull();
      else expect(screen.getByText(step.hint)).toHaveClass('gw-hint');
      const links = screen.queryAllByRole('link', { name: `${access.open} ${way.newTab}` });
      if (step.url === null) {
        expect(links).toHaveLength(0);
      } else {
        expect(links).toHaveLength(1);
        expect(links[0]).toHaveAttribute('href', step.url);
        expect(links[0]).toHaveAttribute('target', '_blank');
        expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
      }
      // Step 4 holds the form, no other step does.
      if (n === 4) expect(screen.getByLabelText(access.chooseFile)).toBeInTheDocument();
      else expect(screen.queryByLabelText(access.chooseFile)).not.toBeInTheDocument();
    }
    // The page draws the sketch of the step (hidden from screen readers) with the sentence on Google's pages.
    await userEvent.click(station(3));
    expect(document.querySelector('svg.gp')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText(way.changes)).toBeInTheDocument();
  });

  it('compact: numbers only in the track, names hidden, no picture; step 4 with the form', async () => {
    open('compact');
    await screen.findByRole('list', { name: way.track });
    expect(stations()).toHaveLength(4);
    expect(stations().map((button) => button.textContent)).toEqual(['1', '2', '3', '4']);
    // The names are only the names of the buttons, never text on screen.
    for (const name of way.stations) expect(screen.queryByText(name)).not.toBeInTheDocument();
    expect(document.querySelector('svg.gp')).toBeNull();
    expect(screen.queryByText(way.changes)).not.toBeInTheDocument();
    // No sketch, but the sentence on the account with its half sentence about a button named a bit differently (I1).
    expect(screen.getByText(way.account)).toBeVisible();
    expect(way.account).toContain('Heißt einer etwas anders, nimm den, der am besten passt.');
    expect(hidingRules(screen.getByText(way.account))).toEqual([]);
    // One step at a time, as h3 under the dialog's heading.
    expect(screen.getAllByRole('heading')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 3, name: googleWay[0]!.heading })).toBeInTheDocument();
    await userEvent.click(station(4));
    expect(screen.getByRole('heading', { level: 3, name: googleWay[3]!.heading })).toHaveFocus();
    expect(screen.getByLabelText(access.chooseFile)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: access.byHand })).toBeInTheDocument();
  });

  it('the client secret is never in localStorage, the page text after saving, or a URL', async () => {
    let saved: (value: GoogleClientView) => void = () => undefined;
    vi.mocked(saveGoogleClient).mockReturnValueOnce(new Promise((resolve) => { saved = resolve; }));
    localStorage.setItem(GOOGLE_STEPS_KEY, '[1,2,3]');
    localStorage.setItem(GOOGLE_STEP_KEY, '4');
    open();
    await screen.findByRole('heading', { level: 2, name: googleWay[3]!.heading });
    await userEvent.click(screen.getByRole('button', { name: access.byHand }));
    await userEvent.type(screen.getByLabelText(access.clientId), CLIENT_ID);
    await userEvent.type(screen.getByLabelText(access.clientSecret), CLIENT_SECRET);
    // While he types and while Google is asked: not stored, not in the address.
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(CLIENT_SECRET);
    await userEvent.click(screen.getByRole('button', { name: access.save }));
    expect(window.location.href).not.toContain(CLIENT_SECRET);
    await act(async () => saved({ clientId: CLIENT_ID }));
    expect(await screen.findByText(access.current(CLIENT_ID))).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(CLIENT_SECRET);
    expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
    expect(window.location.href).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(CLIENT_SECRET);
    // The steps are done: both keys are gone.
    expect(localStorage.getItem(GOOGLE_STEPS_KEY)).toBeNull();
    expect(localStorage.getItem(GOOGLE_STEP_KEY)).toBeNull();
  });
});
