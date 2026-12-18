import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog.tsx';

/** A button that opens "Ordner hinzufügen", with a field in it and two buttons below. */
function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Öffnen
      </button>
      <Dialog
        title="Ordner hinzufügen"
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <>
            <button type="button" onClick={() => setOpen(false)}>
              Abbrechen
            </button>
            <button type="button">Hinzufügen</button>
          </>
        }
      >
        <p>Wähle einen Ordner.</p>
        <label>
          Name <input />
        </label>
      </Dialog>
    </>
  );
}

/** "Ziel hinzufügen" with a button that opens "Ordner wählen" above it, as the form for a target does. */
function Stacked() {
  const [lower, setLower] = useState(false);
  const [upper, setUpper] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setLower(true)}>
        Öffnen
      </button>
      <Dialog title="Ziel hinzufügen" open={lower} onClose={() => setLower(false)}>
        <label>
          Name <input />
        </label>
        <button type="button" onClick={() => setUpper(true)}>
          Ordner wählen
        </button>
        <Dialog title="Ordner wählen" open={upper} onClose={() => setUpper(false)}>
          <button type="button">Innen</button>
        </Dialog>
      </Dialog>
    </>
  );
}

async function openStacked() {
  render(<Stacked />);
  await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
  await userEvent.click(
    within(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).getByRole('button', { name: 'Ordner wählen' }),
  );
}

/** The dimmed area around a dialog. */
const besideOf = (dialog: HTMLElement) => dialog.parentElement!;

describe('Dialog', () => {
  it('opens with its title, traps focus and closes with escape', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ordner hinzufügen' });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Öffnen' })).toHaveFocus();
  });

  it('renders nothing while closed', () => {
    render(
      <Dialog title="Ordner hinzufügen" open={false} onClose={() => undefined} footer={<button type="button">Hinzufügen</button>}>
        <p>Inhalt</p>
      </Dialog>,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('Inhalt')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('is modal, named by its heading and sits on top of the page', async () => {
    const { container } = render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ordner hinzufügen' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const heading = screen.getByRole('heading', { name: 'Ordner hinzufügen' });
    expect(dialog).toHaveAttribute('aria-labelledby', heading.id);
    expect(container).not.toContainElement(dialog);
    expect(document.body).toContainElement(dialog);
    expect(within(dialog).getByText('Wähle einen Ordner.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Hinzufügen' })).toBeInTheDocument();
  });

  it('puts the first focus on the first field and wraps backwards', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Schließen' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Hinzufügen' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Schließen' })).toHaveFocus();
  });

  it('focuses the dialog itself when it holds nothing to focus', async () => {
    function OnlyText() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Öffnen
          </button>
          <Dialog title="Hinweis" open={open} onClose={() => setOpen(false)}>
            <p>Nur Text.</p>
          </Dialog>
        </>
      );
    }
    render(<OnlyText />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(screen.getByRole('dialog', { name: 'Hinweis' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Schließen' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Schließen' })).toHaveFocus();
  });

  it('closes with its close button', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Öffnen' })).toHaveFocus();
  });

  it('closes with a click beside it, not with a click in it', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ordner hinzufügen' });
    await userEvent.click(within(dialog).getByText('Wähle einen Ordner.'));
    await userEvent.click(dialog);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(besideOf(dialog));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Öffnen' })).toHaveFocus();
  });

  it('does not close when a press starts in it and ends beside it', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    const dialog = screen.getByRole('dialog', { name: 'Ordner hinzufügen' });
    // As when selecting text in the dialog and letting go outside it.
    await userEvent.pointer([
      { keys: '[MouseLeft>]', target: within(dialog).getByText('Wähle einen Ordner.') },
      { pointerName: 'mouse', target: besideOf(dialog) },
      { keys: '[/MouseLeft]', target: besideOf(dialog) },
    ]);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('calls onClose for escape and leaves closing to its owner', async () => {
    const onClose = vi.fn();
    render(
      <Dialog title="Ordner hinzufügen" open onClose={onClose}>
        <input aria-label="Name" />
      </Dialog>,
    );
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('keeps the page behind from scrolling while it is open', async () => {
    render(<Harness />);
    expect(document.documentElement.style.overflow).toBe('');
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(document.documentElement.style.overflow).toBe('hidden');
    await userEvent.keyboard('{Escape}');
    expect(document.documentElement.style.overflow).toBe('');
  });

  it('closes only the upper one of two dialogs', async () => {
    await openStacked();
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Ordner wählen' })).getByRole('button', { name: 'Innen' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(2); // a click in the upper one closes neither
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).toContainElement(document.activeElement as HTMLElement);
    expect(screen.queryByRole('dialog', { name: 'Ordner wählen' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ordner wählen' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Öffnen' })).toHaveFocus();
  });

  it('closes only the upper one with a click beside it', async () => {
    await openStacked();
    await userEvent.click(besideOf(screen.getByRole('dialog', { name: 'Ordner wählen' })));
    expect(screen.queryByRole('dialog', { name: 'Ordner wählen' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })).toBeInTheDocument();
    await userEvent.click(besideOf(screen.getByRole('dialog', { name: 'Ziel hinzufügen' })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps tab in the upper one of two dialogs', async () => {
    await openStacked();
    const upper = screen.getByRole('dialog', { name: 'Ordner wählen' });
    expect(within(upper).getByRole('button', { name: 'Innen' })).toHaveFocus();
    for (let i = 0; i < 4; i += 1) {
      await userEvent.tab();
      expect(upper).toContainElement(document.activeElement as HTMLElement);
    }
  });

  it('answers only the dialog that lies on top, also when both open at once', async () => {
    const onClose = { outer: vi.fn(), inner: vi.fn() };
    render(
      <Dialog title="Außen" open onClose={onClose.outer}>
        <button type="button">A</button>
        <Dialog title="Innen" open onClose={onClose.inner}>
          <button type="button">B</button>
        </Dialog>
      </Dialog>,
    );
    // The later layer on the page lies on top.
    const [, top] = screen.getAllByRole('dialog');
    const topName = top!.getAttribute('aria-labelledby') === screen.getByRole('heading', { name: 'Innen' }).id ? 'inner' : 'outer';
    const belowName = topName === 'inner' ? 'outer' : 'inner';
    expect(top).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(besideOf(top!));
    expect(onClose[topName]).toHaveBeenCalledTimes(2);
    expect(onClose[belowName]).not.toHaveBeenCalled();
  });

  it('keeps a submit in an upper dialog away from a form around the lower one', async () => {
    const inner = vi.fn();
    const outer = vi.fn();
    function FormStack() {
      const [lower, setLower] = useState(false);
      const [upper, setUpper] = useState(false);
      return (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            outer();
          }}
        >
          <button type="button" onClick={() => setLower(true)}>
            Öffnen
          </button>
          <Dialog title="Ziel hinzufügen" open={lower} onClose={() => setLower(false)}>
            <button type="button" onClick={() => setUpper(true)}>
              Ordner wählen
            </button>
            <Dialog title="Ordner wählen" open={upper} onClose={() => setUpper(false)}>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  inner();
                }}
              >
                <button type="submit">Nehmen</button>
              </form>
            </Dialog>
          </Dialog>
        </form>
      );
    }
    render(<FormStack />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Nehmen' }));
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it('keeps the opener that had focus when it opened, even if its content takes focus itself', async () => {
    function AutoFocused() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Öffnen
          </button>
          <Dialog title="Ordner hinzufügen" open={open} onClose={() => setOpen(false)}>
            <input aria-label="Erstes" />
            {/* The case under test: content that takes focus while the dialog opens. */}
            <input aria-label="Name" autoFocus />
          </Dialog>
        </>
      );
    }
    render(<AutoFocused />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Öffnen' })).toHaveFocus();
  });

  /** A row whose button asks before it removes the row; the opener is gone when the dialog closes. */
  function RemovableRow(props: { inMain: boolean }) {
    const [rows, setRows] = useState(['Medien']);
    const [asking, setAsking] = useState<string | null>(null);
    const content = (
      <>
        <h1>Übersicht</h1>
        {rows.map((name) => (
          <p key={name}>
            {name}{' '}
            <button type="button" onClick={() => setAsking(name)}>
              Entfernen
            </button>
          </p>
        ))}
        <button type="button">Weiter</button>
        <Dialog
          title="Wirklich entfernen?"
          open={asking !== null}
          onClose={() => setAsking(null)}
          footer={
            <button
              type="button"
              onClick={() => {
                setRows(rows.filter((row) => row !== asking));
                setAsking(null);
              }}
            >
              Ja, entfernen
            </button>
          }
        >
          <p>Die Backups bleiben erhalten.</p>
        </Dialog>
      </>
    );
    return props.inMain ? <main>{content}</main> : <div>{content}</div>;
  }

  it('puts focus on the page when its opener is gone', async () => {
    render(<RemovableRow inMain />);
    await userEvent.click(screen.getByRole('button', { name: 'Entfernen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ja, entfernen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const main = screen.getByRole('main');
    expect(main).toHaveFocus();
    expect(main).toHaveAttribute('tabindex', '-1');
    // The place it lent itself to focus goes again with the focus.
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Weiter' })).toHaveFocus();
    expect(main).not.toHaveAttribute('tabindex');
  });

  it('puts focus on the first heading when its opener is gone and there is no main', async () => {
    render(<RemovableRow inMain={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Entfernen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ja, entfernen' }));
    const heading = screen.getByRole('heading', { name: 'Übersicht' });
    expect(heading).toHaveFocus();
    expect(heading).toHaveAttribute('tabindex', '-1');
  });

  it('moves no focus when a dialog below the top one closes', async () => {
    function Siblings() {
      const [lower, setLower] = useState(false);
      const [upper, setUpper] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setLower(true)}>
            Öffnen
          </button>
          <Dialog title="Unten" open={lower} onClose={() => setLower(false)}>
            <button type="button" onClick={() => setUpper(true)}>
              Weiter
            </button>
          </Dialog>
          <Dialog title="Oben" open={upper} onClose={() => setUpper(false)}>
            <button type="button" onClick={() => setLower(false)}>
              Unten schließen
            </button>
          </Dialog>
        </>
      );
    }
    render(<Siblings />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    await userEvent.click(screen.getByRole('button', { name: 'Unten schließen' }));
    expect(screen.queryByRole('dialog', { name: 'Unten' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unten schließen' })).toHaveFocus();
    // The upper one's opener went with the lower dialog; focus goes back to where the lower one was opened.
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Öffnen' })).toHaveFocus();
  });

  it('returns focus to the first opener when both dialogs close at once', async () => {
    function CloseBoth() {
      const [lower, setLower] = useState(false);
      const [upper, setUpper] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setLower(true)}>
            Öffnen
          </button>
          <Dialog title="Ziel hinzufügen" open={lower} onClose={() => setLower(false)}>
            <button type="button" onClick={() => setUpper(true)}>
              Ordner wählen
            </button>
            <Dialog title="Ordner wählen" open={upper} onClose={() => setUpper(false)}>
              {/* Closing the lower one takes the upper one, which lies in it, along. */}
              <button type="button" onClick={() => setLower(false)}>
                Alles schließen
              </button>
            </Dialog>
          </Dialog>
        </>
      );
    }
    render(<CloseBoth />);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ordner wählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Alles schließen' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Öffnen' })).toHaveFocus();
    expect(document.querySelectorAll('[inert]')).toHaveLength(0);
  });

  it('makes the page behind inert while it is open', async () => {
    const { container } = render(<Harness />);
    expect(container).not.toHaveAttribute('inert');
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(container).toHaveAttribute('inert');
    expect(besideOf(screen.getByRole('dialog'))).not.toHaveAttribute('inert');
    await userEvent.keyboard('{Escape}');
    expect(container).not.toHaveAttribute('inert');
  });

  it('makes the lower dialog inert only while the upper one is open', async () => {
    await openStacked();
    const lower = besideOf(screen.getByRole('dialog', { name: 'Ziel hinzufügen' }));
    expect(lower).toHaveAttribute('inert');
    expect(besideOf(screen.getByRole('dialog', { name: 'Ordner wählen' }))).not.toHaveAttribute('inert');
    await userEvent.keyboard('{Escape}');
    expect(lower).not.toHaveAttribute('inert');
    await userEvent.keyboard('{Escape}');
    expect(document.querySelectorAll('[inert]')).toHaveLength(0);
  });

  it('gives the page back when it goes away while open', () => {
    const { container, unmount } = render(
      <Dialog title="Ordner hinzufügen" open onClose={() => undefined}>
        <input aria-label="Name" />
      </Dialog>,
    );
    expect(container).toHaveAttribute('inert');
    unmount();
    expect(container).not.toHaveAttribute('inert');
    expect(document.documentElement.style.overflow).toBe('');
  });

  it('leaves an element inert that was inert before it opened', async () => {
    const asleep = document.createElement('div');
    asleep.setAttribute('inert', '');
    document.body.append(asleep);
    try {
      render(<Harness />);
      await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
      await userEvent.keyboard('{Escape}');
      expect(asleep).toHaveAttribute('inert');
    } finally {
      asleep.remove();
    }
  });

  it('keeps the page locked until the last dialog closes', async () => {
    await openStacked();
    expect(document.documentElement.style.overflow).toBe('hidden');
    await userEvent.keyboard('{Escape}');
    expect(document.documentElement.style.overflow).toBe('hidden');
    await userEvent.keyboard('{Escape}');
    expect(document.documentElement.style.overflow).toBe('');
  });
});
