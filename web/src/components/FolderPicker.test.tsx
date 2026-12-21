import type { BrowseResponse } from '@api';
import { act, getDefaultNormalizer, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, browse, makeFolder } from '../api.ts';
import { t } from '../strings.ts';
import { Dialog } from './Dialog.tsx';
import { FolderPicker } from './FolderPicker.tsx';

const refresh = vi.fn();

vi.mock('../api.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  browse: vi.fn(),
  makeFolder: vi.fn(),
}));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh }) }));

const shares: BrowseResponse = {
  root: 'shares',
  path: '/mnt/user',
  parent: null,
  entries: [
    { name: 'Dokumente', path: '/mnt/user/Dokumente' },
    { name: 'Fotos', path: '/mnt/user/Fotos' },
  ],
};
const dokumente: BrowseResponse = {
  root: 'shares',
  path: '/mnt/user/Dokumente',
  parent: '/mnt/user',
  entries: [
    { name: 'Steuer', path: '/mnt/user/Dokumente/Steuer' },
    { name: 'Scans', path: '/mnt/user/Dokumente/Scans' },
  ],
};
const steuer: BrowseResponse = { root: 'shares', path: '/mnt/user/Dokumente/Steuer', parent: '/mnt/user/Dokumente', entries: [] };

const folders: Record<string, BrowseResponse> = {
  '/mnt/user/Dokumente': dokumente,
  '/mnt/user/Dokumente/Steuer': steuer,
};

/** The server: the root without a path, the folders above by their path. */
function serveShares() {
  vi.mocked(browse).mockImplementation(async (_root, path) => {
    if (path === undefined) return shares;
    const folder = folders[path];
    if (folder === undefined) throw new ApiFailure(404, 'path_not_found');
    return folder;
  });
}

/** A promise the test settles by hand. */
function later<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  serveShares();
});

describe('FolderPicker', () => {
  it('walks into a folder and back up through the trail', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    expect(await screen.findByRole('button', { name: 'Steuer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Scans' })).toBeInTheDocument();
    expect(screen.getByText('Dokumente')).toHaveAttribute('aria-current', 'location');
    await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
    expect(await screen.findByRole('button', { name: 'Dokumente' })).toBeInTheDocument();
    expect(screen.getByText('Freigaben')).toHaveAttribute('aria-current', 'location');
    expect(screen.queryByRole('button', { name: 'Steuer' })).not.toBeInTheDocument();
  });

  it('folders are rows of a list and the whole row opens the folder', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    const row = (await screen.findByRole('button', { name: 'Dokumente' })).closest('li')!;
    const list = row.closest('ul')!;
    expect(list).toHaveClass('it-list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    // The row holds one button, and it is the whole row; nothing else in the row to click.
    expect(row.children).toHaveLength(1);
    expect(row.firstElementChild).toBe(screen.getByRole('button', { name: 'Dokumente' }));
    expect(row.firstElementChild).toHaveClass('fp-entry');
    await userEvent.click(row.firstElementChild!);
    expect(await screen.findByRole('button', { name: 'Steuer' })).toBeInTheDocument();
  });

  it('goes back to any folder of the trail', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Steuer' }));
    expect(await screen.findByText('Keine Unterordner.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    expect(await screen.findByRole('button', { name: 'Steuer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Freigaben' })).toBeInTheDocument();
  });

  it('chooses the shown folder', async () => {
    const onChange = vi.fn();
    render(<FolderPicker root="shares" value={null} onChange={onChange} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    await userEvent.click(screen.getByRole('button', { name: 'Diesen Ordner nehmen' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('/mnt/user/Dokumente');
  });

  it('never offers the root itself', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await screen.findByRole('button', { name: 'Dokumente' });
    expect(screen.getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
  });

  it('names the top of the PC \u201eDieser PC\u201c and offers no new folder there', async () => {
    const source = {
      browse: vi.fn(async (): Promise<BrowseResponse> => ({ root: 'pc', path: '', parent: null, entries: [{ name: 'Dokumente', path: 'C:\\Dokumente' }] })),
      makeFolder: vi.fn(),
    };
    render(<FolderPicker root="pc" value={null} onChange={() => undefined} source={source} />);
    expect(await screen.findByRole('button', { name: 'Dokumente' })).toBeInTheDocument();
    expect(screen.getByText('Dieser PC')).toHaveAttribute('aria-current', 'location');
    expect(screen.queryByRole('button', { name: 'Neuer Ordner' })).not.toBeInTheDocument();
    expect(browse).not.toHaveBeenCalled();
  });

  it('names the root of the data tree "Server" and asks for that tree', async () => {
    vi.mocked(browse).mockResolvedValue({ root: 'data', path: '/mnt', parent: null, entries: [{ name: 'ziel', path: '/mnt/ziel' }] });
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    expect(await screen.findByRole('button', { name: 'ziel' })).toBeInTheDocument();
    expect(screen.getByText('Server')).toHaveAttribute('aria-current', 'location');
    expect(browse).toHaveBeenCalledWith('data', undefined);
  });

  it('says that it loads and when a folder has no subfolders', async () => {
    const answer = later<BrowseResponse>();
    vi.mocked(browse).mockReturnValueOnce(answer.promise);
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    expect(screen.getByText('Ordner werden geladen …')).toBeInTheDocument();
    answer.resolve({ ...shares, entries: [] });
    expect(await screen.findByText('Keine Unterordner.')).toBeInTheDocument();
    expect(screen.queryByText('Ordner werden geladen …')).not.toBeInTheDocument();
  });

  it('explains a failure and tries again', async () => {
    vi.mocked(browse).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Server antwortet nicht. Läuft der Container?');
    await userEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByRole('button', { name: 'Dokumente' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(browse).toHaveBeenCalledTimes(2);
  });

  it('loads the session again when the server says it has ended', async () => {
    vi.mocked(browse).mockRejectedValueOnce(new ApiFailure(401, 'not_logged_in'));
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Du bist nicht mehr angemeldet.');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('says when the disk or share did not answer in time', async () => {
    vi.mocked(browse).mockRejectedValueOnce(new ApiFailure(504, 'timed_out'));
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(t.errors.codes.timed_out);
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  it('does not load the session again for other failures', async () => {
    vi.mocked(browse).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await screen.findByRole('alert');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('asks the server only for the folder it shows', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    expect(vi.mocked(browse).mock.calls).toEqual([
      ['shares', undefined],
      ['shares', '/mnt/user/Dokumente'],
    ]);
  });

  it('shows a folder name exactly as the server sends it', async () => {
    // Decomposed umlaut, two spaces and a leading space: none of it is changed.
    const odd = ' Vertra\u0308ge  alt';
    vi.mocked(browse).mockResolvedValue({ ...shares, entries: [{ name: odd, path: `/mnt/user/${odd}` }] });
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    const name = await screen.findByText(odd, { normalizer: getDefaultNormalizer({ trim: false, collapseWhitespace: false }) });
    expect(name.textContent).toBe(odd);
  });

  it('keeps the folder shown that was asked for last, whatever answers first', async () => {
    const slow = later<BrowseResponse>();
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    const entry = await screen.findByRole('button', { name: 'Dokumente' });
    vi.mocked(browse).mockReturnValueOnce(slow.promise);
    await userEvent.click(entry);
    await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
    expect(await screen.findByRole('button', { name: 'Fotos' })).toBeInTheDocument();
    // The late answer and whatever React would make of it, settled before looking.
    await act(async () => {
      slow.resolve(dokumente);
      await slow.promise;
    });
    expect(screen.queryByRole('button', { name: 'Steuer' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fotos' })).toBeInTheDocument();
  });

  it('marks the chosen folder where it is listed', async () => {
    render(<FolderPicker root="shares" value="/mnt/user/Fotos" onChange={() => undefined} />);
    expect(await screen.findByRole('button', { name: 'Fotos' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: 'Dokumente' })).not.toHaveAttribute('aria-current');
  });

  it('moves focus to the folder it opens', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    expect(screen.getByText('Dokumente')).toHaveFocus();
    // From there Tab leads into the list.
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Steuer' })).toHaveFocus();
  });

  it('takes focus to where it is when its caller chooses, so a dialog opens there', () => {
    render(<FolderPicker root="data" value={null} onChange={() => undefined} onShown={() => undefined} />);
    expect(screen.getByText('Server')).toHaveFocus();
  });

  it('leaves focus alone when it chooses itself', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await screen.findByRole('button', { name: 'Dokumente' });
    expect(screen.getByText('Freigaben')).not.toHaveFocus();
  });

  it('takes focus to where it is when asked to, and still chooses itself', async () => {
    const onChange = vi.fn();
    render(<FolderPicker root="shares" value={null} onChange={onChange} focusOnStart />);
    expect(screen.getByText('Freigaben')).toHaveFocus();
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await userEvent.click(screen.getByRole('button', { name: 'Diesen Ordner nehmen' }));
    expect(onChange).toHaveBeenCalledWith('/mnt/user/Dokumente');
  });

  it('leaves the choosing to its caller when the caller follows the folder shown', async () => {
    const onShown = vi.fn();
    const onChange = vi.fn();
    render(<FolderPicker root="shares" value={null} onChange={onChange} onShown={onShown} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    expect(onShown).toHaveBeenLastCalledWith('/mnt/user/Dokumente');
    await userEvent.click(await screen.findByRole('button', { name: 'Freigaben' }));
    expect(onShown).toHaveBeenLastCalledWith(null);
    expect(screen.queryByRole('button', { name: 'Diesen Ordner nehmen' })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('FolderPicker: the levels it has shown', () => {
  /** How often the folder at `path` was asked for; undefined is the root. */
  const callsFor = (path: string | undefined) => vi.mocked(browse).mock.calls.filter(([, asked]) => asked === path).length;

  it('shows a level it has loaded at once when the person comes back, without asking again', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Steuer' }));
    await screen.findByText('Keine Unterordner.');
    // Back by the trail: the list stands at once, no loading line in between.
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    expect(screen.getByRole('button', { name: 'Steuer' })).toBeInTheDocument();
    expect(screen.queryByText('Ordner werden geladen …')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
    expect(screen.getByRole('button', { name: 'Fotos' })).toBeInTheDocument();
    // And into a folder again.
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    expect(screen.getByRole('button', { name: 'Scans' })).toBeInTheDocument();
    expect(screen.getByText('Dokumente')).toHaveAttribute('aria-current', 'location');
    expect(callsFor(undefined)).toBe(1);
    expect(callsFor('/mnt/user/Dokumente')).toBe(1);
    expect(callsFor('/mnt/user/Dokumente/Steuer')).toBe(1);
  });

  it('still moves the focus to the folder it shows from memory', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
    expect(screen.getByText('Freigaben')).toHaveFocus();
  });

  it('never remembers a failed load', async () => {
    vi.mocked(browse).mockImplementation(async (_root, path) => {
      if (path === undefined) return shares;
      throw new ApiFailure(0, 'network');
    });
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
    serveShares();
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    expect(await screen.findByRole('button', { name: 'Steuer' })).toBeInTheDocument();
    expect(callsFor('/mnt/user/Dokumente')).toBe(2);
  });

  it('asks again for a level after \u201eErneut versuchen\u201c there', async () => {
    vi.mocked(browse).mockRejectedValueOnce(new ApiFailure(0, 'network'));
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Erneut versuchen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
    expect(screen.getByRole('button', { name: 'Fotos' })).toBeInTheDocument();
    expect(callsFor(undefined)).toBe(2);
  });

  it('belongs to one source: another one is asked anew', async () => {
    const answer = (name: string) => async (path?: string): Promise<BrowseResponse> => ({
      root: 'pc', path: path ?? '', parent: null, entries: [{ name, path: `C:\\${name}` }],
    });
    const first = { browse: vi.fn(answer('Erster')), makeFolder: vi.fn() };
    const second = { browse: vi.fn(answer('Zweiter')), makeFolder: vi.fn() };
    const { rerender } = render(<FolderPicker root="pc" value={null} onChange={() => undefined} source={first} />);
    expect(await screen.findByRole('button', { name: 'Erster' })).toBeInTheDocument();
    rerender(<FolderPicker root="pc" value={null} onChange={() => undefined} source={second} />);
    expect(await screen.findByRole('button', { name: 'Zweiter' })).toBeInTheDocument();
    expect(second.browse).toHaveBeenCalledTimes(1);
  });

  it('asks only once for a level that is still loading when the person comes back to it', async () => {
    const slow = later<BrowseResponse>();
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    const entry = await screen.findByRole('button', { name: 'Dokumente' });
    vi.mocked(browse).mockReturnValueOnce(slow.promise);
    await userEvent.click(entry);
    await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    expect(screen.getByText('Ordner werden geladen …')).toBeInTheDocument();
    await act(async () => {
      slow.resolve(dokumente);
      await slow.promise;
    });
    expect(await screen.findByRole('button', { name: 'Steuer' })).toBeInTheDocument();
    expect(callsFor('/mnt/user/Dokumente')).toBe(1);
  });
});

/** The picker with ticks, its choice kept as the dialog keeps it. */
function MultiPicker(props: {
  taken?: string[];
  onChange?(path: string): void;
  startWith?: string[];
  busy?: string[];
  lockOn?: { describedBy?: string };
  onToggle?(path: string, on: boolean): void;
}) {
  const [chosen, setChosen] = useState<string[]>(props.startWith ?? []);
  return (
    <>
      <p id="why-locked">Wähle mindestens ein Ziel.</p>
      <FolderPicker
        root="shares"
        value={null}
        onChange={(path) => {
          props.onChange?.(path);
          setChosen((before) => [...before, path]);
        }}
        multi={{
          chosen,
          taken: props.taken ?? [],
          onToggle: (entry, on) => {
            props.onToggle?.(entry.path, on);
            setChosen((before) => (on ? [...before, entry.path] : before.filter((path) => path !== entry.path)));
          },
          ...(props.busy === undefined ? {} : { busy: props.busy }),
          ...(props.lockOn === undefined ? {} : { lockOn: props.lockOn }),
        }}
      />
    </>
  );
}

describe('FolderPicker with ticks', () => {
  const box = (name: string) => screen.getByRole('checkbox', { name: `${name} auswählen` });

  it('has a tick in front of each folder, and the name still opens the folder', async () => {
    render(<MultiPicker />);
    const row = (await screen.findByRole('button', { name: 'Dokumente' })).closest('li')!;
    expect(within(row).getByRole('checkbox', { name: 'Dokumente auswählen' })).not.toBeChecked();
    // The tick first, then the button that opens the folder.
    const controls = [...row.querySelectorAll<HTMLElement>('input, button')];
    expect(controls).toEqual([within(row).getByRole('checkbox'), within(row).getByRole('button')]);
    expect(controls[1]).toHaveClass('fp-entry');
    await userEvent.click(controls[1]!);
    expect(await screen.findByRole('checkbox', { name: 'Steuer auswählen' })).toBeInTheDocument();
  });

  it('ticks and unticks a folder without opening it', async () => {
    render(<MultiPicker />);
    await screen.findByRole('button', { name: 'Dokumente' });
    await userEvent.click(box('Dokumente'));
    expect(box('Dokumente')).toBeChecked();
    await userEvent.click(box('Fotos'));
    await userEvent.click(box('Dokumente'));
    expect(box('Dokumente')).not.toBeChecked();
    expect(box('Fotos')).toBeChecked();
    expect(screen.getByText('Freigaben')).toHaveAttribute('aria-current', 'location');
    expect(browse).toHaveBeenCalledTimes(1);
  });

  it('shows a folder stored already ticked and locked, and says so', async () => {
    render(<MultiPicker taken={['/mnt/user/Fotos']} />);
    await screen.findByRole('button', { name: 'Fotos' });
    expect(box('Fotos')).toBeChecked();
    expect(box('Fotos')).toBeDisabled();
    expect(box('Fotos')).toHaveAccessibleDescription('schon hinzugefügt');
    expect(screen.getByText('schon hinzugefügt')).toBeVisible();
    // The name stays the name of the button.
    expect(screen.getByRole('button', { name: 'Fotos' })).toBeInTheDocument();
    expect(box('Dokumente')).toBeEnabled();
    expect(box('Dokumente')).not.toHaveAccessibleDescription();
  });

  it('takes the folder shown with \u201eDiesen Ordner nehmen\u201c and goes up, where it stands ticked', async () => {
    const onChange = vi.fn();
    render(<MultiPicker onChange={onChange} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await userEvent.click(box('Steuer'));
    await userEvent.click(screen.getByRole('button', { name: 'Diesen Ordner nehmen' }));
    expect(onChange).toHaveBeenCalledWith('/mnt/user/Dokumente');
    // One level up, at once from memory.
    expect(screen.getByText('Freigaben')).toHaveAttribute('aria-current', 'location');
    expect(screen.getByText('Freigaben')).toHaveFocus();
    expect(box('Dokumente')).toBeChecked();
    expect(browse).toHaveBeenCalledTimes(2);
    // Back in the folder, what was ticked there is ticked still.
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    expect(box('Steuer')).toBeChecked();
    expect(box('Scans')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
  });

  it('locks a tick while it is sent, yet keeps it focusable; a press changes nothing', async () => {
    const onToggle = vi.fn();
    render(<MultiPicker startWith={['/mnt/user/Fotos']} busy={['/mnt/user/Fotos']} onToggle={onToggle} />);
    await screen.findByRole('button', { name: 'Fotos' });
    expect(box('Fotos')).toBeChecked();
    expect(box('Fotos')).toHaveAttribute('aria-disabled', 'true');
    expect(box('Fotos')).toBeEnabled();
    await userEvent.click(box('Fotos'));
    expect(onToggle).not.toHaveBeenCalled();
    expect(box('Fotos')).toBeChecked();
    expect(box('Fotos')).toHaveFocus();
    expect(box('Dokumente')).not.toHaveAttribute('aria-disabled');
  });

  it('locks \u201eDiesen Ordner nehmen\u201c while the folder shown is sent', async () => {
    render(<MultiPicker busy={['/mnt/user/Dokumente']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    expect(screen.getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
  });

  it('locks every tick that is off and \u201eDiesen Ordner nehmen\u201c while nothing can be ticked on; a ticked one stays free', async () => {
    const onToggle = vi.fn();
    render(<MultiPicker startWith={['/mnt/user/Fotos']} lockOn={{ describedBy: 'why-locked' }} onToggle={onToggle} />);
    await screen.findByRole('button', { name: 'Dokumente' });
    expect(box('Dokumente')).toBeDisabled();
    expect(box('Dokumente')).toHaveAccessibleDescription('Wähle mindestens ein Ziel.');
    expect(box('Fotos')).toBeEnabled();
    await userEvent.click(box('Fotos'));
    expect(onToggle).toHaveBeenCalledWith('/mnt/user/Fotos', false);
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    const take = screen.getByRole('button', { name: 'Diesen Ordner nehmen' });
    expect(take).toBeDisabled();
    expect(take).toHaveAccessibleDescription('Wähle mindestens ein Ziel.');
  });

  it('locks \u201eDiesen Ordner nehmen\u201c for a folder stored already', async () => {
    render(<MultiPicker taken={['/mnt/user/Dokumente']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    expect(screen.getByRole('button', { name: 'Diesen Ordner nehmen' })).toBeDisabled();
  });

  describe('a folder the caller never takes (Etappe 17)', () => {
    const appdata: BrowseResponse = {
      root: 'shares',
      path: '/mnt/user/appdata',
      parent: '/mnt/user',
      entries: [{ name: 'plex', path: '/mnt/user/appdata/plex' }],
    };
    const locked = (entry: { path: string }) =>
      entry.path === '/mnt/user/appdata' ? { note: 'nicht als Ganzes', why: 'Wähle Ordner darin.' } : undefined;

    beforeEach(() => {
      vi.mocked(browse).mockImplementation(async (_root, path) => {
        if (path === undefined) return { ...shares, entries: [...shares.entries, { name: 'appdata', path: '/mnt/user/appdata', appdataRoot: true }] };
        if (path === '/mnt/user/appdata') return appdata;
        throw new ApiFailure(404, 'path_not_found');
      });
    });

    function LockedPicker(props: { onChange(path: string): void; onToggle(path: string): void }) {
      return (
        <FolderPicker
          root="shares"
          value={null}
          onChange={props.onChange}
          locked={locked}
          multi={{ chosen: [], taken: [], onToggle: (entry) => props.onToggle(entry.path) }}
        />
      );
    }

    it('shows its tick empty and locked with the note; the other folders stay as they are', async () => {
      const onToggle = vi.fn();
      render(<LockedPicker onChange={() => undefined} onToggle={onToggle} />);
      await screen.findByRole('button', { name: 'appdata' });
      expect(box('appdata')).not.toBeChecked();
      expect(box('appdata')).toBeDisabled();
      expect(box('appdata')).toHaveAccessibleDescription('nicht als Ganzes');
      expect(screen.getByText('nicht als Ganzes')).toBeVisible();
      await userEvent.click(box('appdata'));
      expect(onToggle).not.toHaveBeenCalled();
      expect(box('Dokumente')).toBeEnabled();
      expect(box('Dokumente')).not.toHaveAccessibleDescription();
    });

    it('can be opened: inside, „Diesen Ordner nehmen“ is locked and says why; a folder in it is ticked as any other', async () => {
      const onChange = vi.fn();
      const onToggle = vi.fn();
      render(<LockedPicker onChange={onChange} onToggle={onToggle} />);
      await userEvent.click(await screen.findByRole('button', { name: 'appdata' }));
      await screen.findByRole('button', { name: 'plex' });
      const take = screen.getByRole('button', { name: 'Diesen Ordner nehmen' });
      expect(take).toBeDisabled();
      expect(take).toHaveAccessibleDescription('Wähle Ordner darin.');
      expect(screen.getByText('Wähle Ordner darin.')).toBeVisible();
      expect(onChange).not.toHaveBeenCalled();
      expect(box('plex')).toBeEnabled();
      await userEvent.click(box('plex'));
      expect(onToggle).toHaveBeenCalledWith('/mnt/user/appdata/plex');
      // Back at the shares and in another folder, the sentence is gone.
      await userEvent.click(screen.getByRole('button', { name: 'Freigaben' }));
      expect(screen.queryByText('Wähle Ordner darin.')).not.toBeInTheDocument();
    });
  });

  it('without ticks, \u201eDiesen Ordner nehmen\u201c stays in the folder', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    await userEvent.click(screen.getByRole('button', { name: 'Diesen Ordner nehmen' }));
    expect(screen.getByText('Dokumente')).toHaveAttribute('aria-current', 'location');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows the caller’s text at the right of a row, and puts the rows in the caller’s order', async () => {
    const sizes: Record<string, number> = { '/mnt/user/Dokumente': 5, '/mnt/user/Fotos': 9 };
    render(
      <FolderPicker
        root="shares"
        value={null}
        onChange={() => undefined}
        detail={(entry) => (sizes[entry.path] === undefined ? undefined : `${sizes[entry.path]} GB`)}
        compare={(a, b) => (sizes[b.path] ?? -1) - (sizes[a.path] ?? -1)}
      />,
    );
    await screen.findByRole('button', { name: 'Dokumente' });
    // The biggest first; the name of the button stays the folder's name, the text describes it.
    const names = screen.getAllByRole('button', { name: /^(Dokumente|Fotos)$/ }).map((button) => button.textContent);
    expect(names[0]).toContain('Fotos');
    expect(screen.getByRole('button', { name: 'Fotos' })).toHaveAccessibleDescription('9 GB');
    expect(screen.getByText('5 GB')).toBeVisible();
  });

  it('leaves a row without text alone, and keeps the server’s order without `compare`', async () => {
    const { container } = render(<FolderPicker root="shares" value={null} onChange={() => undefined} detail={() => undefined} />);
    await screen.findByRole('button', { name: 'Dokumente' });
    const rows = [...container.querySelectorAll('.fp-list > li')];
    expect(rows[0]).toHaveTextContent('Dokumente');
    expect(rows[1]).toHaveTextContent('Fotos');
    expect(screen.getByRole('button', { name: 'Dokumente' })).not.toHaveAccessibleDescription();
  });

  it('names the root and the choosing button as the caller asks, and keeps the root locked', async () => {
    render(
      <FolderPicker
        root="shares"
        value={null}
        onChange={() => undefined}
        rootLabel="appdata"
        takeLabel="Diesen Ordner auslassen"
        multi={{ chosen: [], taken: [], onToggle: () => undefined }}
      />,
    );
    await screen.findByRole('button', { name: 'Dokumente' });
    expect(screen.getByText('appdata')).toHaveAttribute('aria-current', 'location');
    expect(screen.queryByText('Freigaben')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Diesen Ordner auslassen' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Diesen Ordner nehmen' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Dokumente' }));
    await screen.findByRole('button', { name: 'Steuer' });
    expect(screen.getByRole('button', { name: 'Diesen Ordner auslassen' })).toBeEnabled();
    // The crumb of the root carries the caller's name too.
    expect(screen.getByRole('button', { name: 'appdata' })).toBeInTheDocument();
  });
});

describe('FolderPicker: Neuer Ordner', () => {
  const NOT_HERE = 'Hier lässt sich kein Ordner anlegen. Öffne zuerst eine Freigabe oder einen Ordner auf einer Platte.';
  const made = { name: 'unraid-backup', path: '/mnt/user/Backups/unraid-backup' };

  /** The data tree as on Unraid: the root, a share root, a share, then whatever was made in it. */
  const tree: Record<string, BrowseResponse> = {
    '/mnt/user': { root: 'data', path: '/mnt/user', parent: '/mnt', entries: [{ name: 'Backups', path: '/mnt/user/Backups' }] },
    '/mnt/user/Backups': { root: 'data', path: '/mnt/user/Backups', parent: '/mnt/user', entries: [] },
    [made.path]: { root: 'data', path: made.path, parent: '/mnt/user/Backups', entries: [] },
  };

  beforeEach(() => {
    vi.mocked(browse).mockImplementation(async (root, path) => {
      if (root === 'shares') return path === undefined ? shares : folders[path]!;
      if (path === undefined) {
        return { root: 'data', path: '/mnt', parent: null, entries: [{ name: 'disk1', path: '/mnt/disk1' }, { name: 'user', path: '/mnt/user' }] };
      }
      const folder = tree[path];
      if (folder === undefined) throw new ApiFailure(404, 'path_not_found');
      return folder;
    });
    vi.mocked(makeFolder).mockResolvedValue(made);
  });

  /** How often the data tree's folder at `path` was asked for. */
  const callsFor = (path: string) =>
    vi.mocked(browse).mock.calls.filter(([root, asked]) => root === 'data' && asked === path).length;
  const newFolder = () => screen.getByRole('button', { name: 'Neuer Ordner' });
  const field = () => screen.getByLabelText('Name des neuen Ordners');

  /** Goes from the root of the data tree into the share `Backups`. */
  async function intoBackups(): Promise<void> {
    await userEvent.click(await screen.findByRole('button', { name: 'user' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Backups' }));
    await screen.findByText('Keine Unterordner.');
  }

  it('is offered only in the picker for a target, on the data tree', async () => {
    const { unmount } = render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await screen.findByRole('button', { name: 'Dokumente' });
    expect(screen.queryByRole('button', { name: 'Neuer Ordner' })).not.toBeInTheDocument();
    unmount();
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await screen.findByRole('button', { name: 'user' });
    expect(newFolder()).toBeInTheDocument();
  });

  it('is locked at the root and one level below, and says why when pressed or focused', async () => {
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await screen.findByRole('button', { name: 'user' });
    // Locked, yet focusable, so it can say why.
    expect(newFolder()).toHaveAttribute('aria-disabled', 'true');
    expect(newFolder()).toBeEnabled();
    expect(screen.queryByText(NOT_HERE)).not.toBeInTheDocument();
    await userEvent.click(newFolder());
    expect(screen.getByText(NOT_HERE)).toBeVisible();
    expect(newFolder()).toHaveAccessibleDescription(NOT_HERE);
    expect(screen.queryByLabelText('Name des neuen Ordners')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'user' }));
    await screen.findByRole('button', { name: 'Backups' });
    expect(newFolder()).toHaveAttribute('aria-disabled', 'true');
    // Another folder: the sentence comes again when it is wanted, here by the keyboard.
    expect(screen.queryByText(NOT_HERE)).not.toBeInTheDocument();
    act(() => newFolder().focus());
    expect(screen.getByText(NOT_HERE)).toBeVisible();
    expect(newFolder()).toHaveAccessibleDescription(NOT_HERE);
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByLabelText('Name des neuen Ordners')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Backups' }));
    await screen.findByText('Keine Unterordner.');
    expect(newFolder()).not.toHaveAttribute('aria-disabled');
    expect(newFolder()).not.toHaveAccessibleDescription();
    expect(screen.queryByText(NOT_HERE)).not.toBeInTheDocument();
    expect(makeFolder).not.toHaveBeenCalled();
  });

  it('opens a small form with the focus in its field; Escape closes the form and not the dialog', async () => {
    const onClose = vi.fn();
    render(
      <Dialog title="Ordner wählen" open onClose={onClose}>
        <FolderPicker root="data" value={null} onChange={() => undefined} />
      </Dialog>,
    );
    await intoBackups();
    await userEvent.click(newFolder());
    expect(field()).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Anlegen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nicht anlegen' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByLabelText('Name des neuen Ordners')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(newFolder()).toHaveFocus();
    // Without the form, Escape is the dialog's again.
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes the form with \u201eNicht anlegen" and makes nothing', async () => {
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.type(field(), 'neu');
    await userEvent.click(screen.getByRole('button', { name: 'Nicht anlegen' }));
    expect(screen.queryByLabelText('Name des neuen Ordners')).not.toBeInTheDocument();
    expect(newFolder()).toHaveFocus();
    expect(makeFolder).not.toHaveBeenCalled();
  });

  it('makes the folder with \u201eAnlegen", enters it and takes the focus to \u201eDiesen Ordner nehmen"', async () => {
    const onChange = vi.fn();
    render(<FolderPicker root="data" value={null} onChange={onChange} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.type(field(), 'unraid-backup');
    await userEvent.click(screen.getByRole('button', { name: 'Anlegen' }));
    expect(makeFolder).toHaveBeenCalledWith('/mnt/user/Backups', 'unraid-backup');
    expect(await screen.findByText('unraid-backup')).toHaveAttribute('aria-current', 'location');
    expect(await screen.findByText('Keine Unterordner.')).toBeInTheDocument();
    expect(browse).toHaveBeenLastCalledWith('data', made.path);
    expect(screen.queryByLabelText('Name des neuen Ordners')).not.toBeInTheDocument();
    const take = screen.getByRole('button', { name: 'Diesen Ordner nehmen' });
    expect(take).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith(made.path);
  });

  it('asks again for the folder a new folder was made in, when the person goes back to it', async () => {
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    // From now on the share holds the new folder.
    const serve = vi.mocked(browse).getMockImplementation()!;
    vi.mocked(browse).mockImplementation(async (root, path) =>
      path === '/mnt/user/Backups' ? { ...tree[path]!, entries: [made] } : serve(root, path),
    );
    await userEvent.click(newFolder());
    await userEvent.type(field(), 'unraid-backup{Enter}');
    expect(await screen.findByText('unraid-backup')).toHaveAttribute('aria-current', 'location');
    await userEvent.click(screen.getByRole('button', { name: 'Backups' }));
    expect(await screen.findByRole('button', { name: 'unraid-backup' })).toBeInTheDocument();
    expect(callsFor('/mnt/user/Backups')).toBe(2);
    // The levels above are shown from memory.
    await userEvent.click(screen.getByRole('button', { name: 'user' }));
    expect(screen.getByRole('button', { name: 'Backups' })).toBeInTheDocument();
    expect(callsFor('/mnt/user')).toBe(1);
  });

  it('sends with Enter, without white space at either end of the name', async () => {
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.type(field(), '  unraid-backup {Enter}');
    expect(makeFolder).toHaveBeenCalledTimes(1);
    expect(makeFolder).toHaveBeenCalledWith('/mnt/user/Backups', 'unraid-backup');
    expect(await screen.findByText('unraid-backup')).toHaveAttribute('aria-current', 'location');
  });

  it('asks for a name before it sends', async () => {
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.type(field(), '   {Enter}');
    expect(makeFolder).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Gib einen Namen ein.');
    expect(field()).toHaveAccessibleDescription('Gib einen Namen ein.');
    expect(field()).toHaveFocus();
  });

  it.each([
    ['invalid_input', 400, 'Der Name darf keinen Schrägstrich enthalten, nicht mit einem Punkt beginnen und höchstens 100 Zeichen lang sein.'],
    ['folder_exists', 409, 'Den Ordner gibt es schon.'],
    ['folder_not_here', 400, NOT_HERE],
    ['folder_in_target', 400, 'In einem Backup-Ziel und im Datenordner der App lässt sich kein Ordner anlegen. Geh eine Ebene höher.'],
    ['folder_not_created', 500, 'Der Ordner ließ sich nicht anlegen. Lässt sich dort schreiben?'],
    ['network', 0, 'Der Server antwortet nicht. Läuft der Container?'],
    // Not the general text: the folder may have been made all the same.
    ['timed_out', 504, t.folderPicker.newFolderTimedOut],
  ] as const)('says %s under the field, which keeps its text and the focus, and loads the list again', async (code, status, text) => {
    const failure = new ApiFailure(status, code);
    if (code === 'invalid_input') failure.field = 'name';
    vi.mocked(makeFolder).mockRejectedValue(failure);
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.type(field(), 'unraid-backup');
    await userEvent.click(screen.getByRole('button', { name: 'Anlegen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(field()).toHaveAccessibleDescription(text);
    expect(field()).toHaveValue('unraid-backup');
    expect(field()).toHaveFocus();
    // Still in the share: nothing was entered.
    expect(screen.getByText('Backups')).toHaveAttribute('aria-current', 'location');
    expect(refresh).not.toHaveBeenCalled();
    // The folder may exist all the same: the list of the share is asked for once more, the focus stays in the field.
    await waitFor(() => expect(callsFor('/mnt/user/Backups')).toBe(2));
    expect(await screen.findByText('Keine Unterordner.')).toBeInTheDocument();
    expect(field()).toHaveFocus();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('shows a folder that appeared while making it timed out, once the list is loaded again', async () => {
    vi.mocked(makeFolder).mockRejectedValue(new ApiFailure(504, 'timed_out'));
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    // From now on the share holds the folder: the server made it, but answered too late.
    const serve = vi.mocked(browse).getMockImplementation()!;
    vi.mocked(browse).mockImplementation(async (root, path) =>
      path === '/mnt/user/Backups' ? { ...tree[path]!, entries: [made] } : serve(root, path),
    );
    await userEvent.click(newFolder());
    await userEvent.type(field(), 'unraid-backup{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(t.folderPicker.newFolderTimedOut);
    expect(await screen.findByRole('button', { name: 'unraid-backup' })).toBeInTheDocument();
    expect(field()).toHaveFocus();
    expect(field()).toHaveValue('unraid-backup');
  });

  it('locks its buttons while the folder is made', async () => {
    const answer = later<{ name: string; path: string }>();
    vi.mocked(makeFolder).mockReturnValue(answer.promise);
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.type(field(), 'unraid-backup{Enter}');
    expect(screen.getByRole('button', { name: 'Anlegen' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Nicht anlegen' })).toHaveAttribute('aria-disabled', 'true');
    // The locked buttons say why, tied to the field.
    expect(screen.getByRole('status')).toHaveTextContent('Ordner wird angelegt \u2026');
    expect(field()).toHaveAccessibleDescription('Ordner wird angelegt \u2026');
    expect(field()).toHaveAttribute('readonly');
    await userEvent.click(screen.getByRole('button', { name: 'Anlegen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Nicht anlegen' }));
    await userEvent.keyboard('{Escape}');
    expect(field()).toBeInTheDocument();
    expect(makeFolder).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer.resolve(made);
      await answer.promise;
    });
    expect(await screen.findByText('unraid-backup')).toHaveAttribute('aria-current', 'location');
  });

  it('loads the session again when the server says it has ended', async () => {
    vi.mocked(makeFolder).mockRejectedValue(new ApiFailure(401, 'not_logged_in'));
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.type(field(), 'unraid-backup{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Du bist nicht mehr angemeldet.');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('closes the form when another folder is shown', async () => {
    render(<FolderPicker root="data" value={null} onChange={() => undefined} />);
    await intoBackups();
    await userEvent.click(newFolder());
    await userEvent.click(screen.getByRole('button', { name: 'user' }));
    await screen.findByRole('button', { name: 'Backups' });
    expect(screen.queryByLabelText('Name des neuen Ordners')).not.toBeInTheDocument();
  });

  it('takes its folders from the given source', async () => {
    const source = {
      browse: vi.fn(async (path?: string): Promise<BrowseResponse> =>
        path === undefined
          ? { root: 'data', path: 'C:', parent: null, entries: [{ name: 'Users', path: 'C:/Users' }] }
          : { root: 'data', path, parent: 'C:', entries: [{ name: 'Downloads', path: 'C:/Users/Downloads' }] }),
      makeFolder: vi.fn(async (parent: string, name: string) => ({ name, path: `${parent}/${name}` })),
    };
    render(<FolderPicker root="data" value={null} onChange={() => undefined} source={source} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Users' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Downloads' }));
    expect(source.browse).toHaveBeenCalledWith(undefined);
    expect(source.browse).toHaveBeenCalledWith('C:/Users');
    expect(source.browse).toHaveBeenCalledWith('C:/Users/Downloads');
    await userEvent.click(screen.getByRole('button', { name: 'Neuer Ordner' }));
    await userEvent.type(screen.getByLabelText('Name des neuen Ordners'), 'Wiederhergestellt{Enter}');
    expect(source.makeFolder).toHaveBeenCalledWith('C:/Users/Downloads', 'Wiederhergestellt');
    expect(await screen.findByText('Wiederhergestellt')).toHaveAttribute('aria-current', 'location');
    expect(browse).not.toHaveBeenCalled();
    expect(makeFolder).not.toHaveBeenCalled();
  });

  it('asks the app for the folders of its root without a source', async () => {
    render(<FolderPicker root="shares" value={null} onChange={() => undefined} />);
    await screen.findByRole('button', { name: 'Dokumente' });
    expect(browse).toHaveBeenCalledWith('shares', undefined);
  });
});
