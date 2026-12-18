import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Fold, type FoldProps } from './Fold.tsx';

function renderFold(overrides: Partial<FoldProps> = {}) {
  const onToggle = vi.fn();
  const props: FoldProps = {
    id: 'ziele',
    icon: 'targets',
    title: 'Ziele',
    level: 2,
    line: '3 Ziele, alle erreichbar',
    attention: null,
    open: false,
    onToggle,
    variant: 'band',
    children: <p>Der Inhalt</p>,
    ...overrides,
  };
  const view = render(<Fold {...props} />);
  const details = view.container.querySelector('details')!;
  return { ...view, details, summary: details.querySelector('summary')!, onToggle, props };
}

/** A caller that keeps the state, as the pages do. */
function Steered(props: { onToggle(open: boolean): void; initial?: boolean }) {
  const [open, setOpen] = useState(props.initial ?? false);
  return (
    <Fold
      id="zeitplan"
      icon="schedule"
      title="Zeitplan"
      level={2}
      line="Jede Nacht"
      attention={null}
      open={open}
      onToggle={(next) => {
        props.onToggle(next);
        setOpen(next);
      }}
      variant="band"
    >
      <p>Inhalt des Zeitplans</p>
    </Fold>
  );
}

describe('Fold', () => {
  it('is a details with id; its summary holds the heading of its level, the line and the chevron', () => {
    const { details, summary, container } = renderFold();
    expect(container.children).toHaveLength(1);
    expect(details).toHaveAttribute('id', 'ziele');
    expect(details).toHaveClass('fold');
    expect(details.firstElementChild).toBe(summary);
    // U1: Testing Library finds the h2 inside the summary as a heading of level 2.
    const heading = screen.getByRole('heading', { level: 2, name: 'Ziele' });
    expect(summary).toContainElement(heading);
    expect(heading.tagName).toBe('H2');
    expect(heading).toHaveClass('fold-title');
    const line = summary.querySelector('.fold-line')!;
    expect(line).toHaveTextContent('3 Ziele, alle erreichbar');
    const chevron = summary.querySelector('.fold-chevron')!;
    expect(chevron.querySelector('svg')).toHaveAttribute('data-icon', 'chevron');
    // The order in the line: tile, text, angle last.
    expect(summary.lastElementChild).toBe(chevron);
    // Only phrasing and heading content in the summary: no div, no p.
    expect(summary.querySelectorAll('div, p')).toHaveLength(0);
  });

  it('takes the level 3 as an h3', () => {
    renderFold({ level: 3, title: 'Lokale Platte', variant: 'card', icon: undefined });
    expect(screen.getByRole('heading', { level: 3, name: 'Lokale Platte' }).tagName).toBe('H3');
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
  });

  it('is controlled: open comes from outside, a click calls onToggle once with the new state, no loop (U2)', async () => {
    const { details, summary, onToggle, rerender, props } = renderFold();
    expect(details).not.toHaveAttribute('open');
    await userEvent.click(summary);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(true);
    // The caller has not opened it: it stays closed.
    expect(details).not.toHaveAttribute('open');
    // Opened from outside: no call back, also after the toggle event of the browser.
    onToggle.mockClear();
    rerender(<Fold {...props} open />);
    expect(details).toHaveAttribute('open');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onToggle).not.toHaveBeenCalled();
    await userEvent.click(summary);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(false);
  });

  it('opens and closes with a caller that keeps the state, each click one call', async () => {
    // Enter and Space on a summary are a click in the browser (its own behaviour; jsdom does not play it).
    const onToggle = vi.fn();
    const { container } = render(<Steered onToggle={onToggle} />);
    const details = container.querySelector('details')!;
    const summary = details.querySelector('summary')!;
    await userEvent.click(summary);
    expect(details).toHaveAttribute('open');
    await userEvent.click(summary);
    expect(details).not.toHaveAttribute('open');
    await userEvent.click(summary);
    expect(details).toHaveAttribute('open');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onToggle.mock.calls).toEqual([[true], [false], [true]]);
  });

  it('tells the caller when the browser opens it by itself (its search)', async () => {
    const { details, onToggle } = renderFold();
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('keeps its body in the DOM while closed', () => {
    const { details } = renderFold();
    expect(details).not.toHaveAttribute('open');
    const body = details.querySelector(':scope > .fold-body')!;
    expect(body).toHaveTextContent('Der Inhalt');
    expect(within(details).getByText('Der Inhalt')).toBeInTheDocument();
  });

  it('shows a StateIcon of the level before the line when attention is set', () => {
    const { summary, rerender, props } = renderFold({ attention: 'error', line: 'Ein Ziel fehlt' });
    const line = summary.querySelector('.fold-line')!;
    expect(line.firstElementChild).toHaveClass('si', 'si-error');
    expect(line).toHaveTextContent('Ein Ziel fehlt');
    rerender(<Fold {...props} attention="warning" />);
    expect(summary.querySelector('.fold-line')!.firstElementChild).toHaveClass('si', 'si-warning');
    rerender(<Fold {...props} attention={null} />);
    expect(summary.querySelector('.fold-line .si')).toBeNull();
  });

  it('band: icon tile and class card; card: aside first, no tile, class tile', () => {
    const band = renderFold({ aside: <span data-testid="band-aside">3</span> });
    expect(band.details).toHaveClass('fold', 'fold-band', 'card');
    expect(band.details).not.toHaveClass('tile');
    const tile = band.summary.firstElementChild!;
    expect(tile).toHaveClass('fold-icon', 'tile');
    expect(tile.querySelector('svg')).toHaveAttribute('data-icon', 'targets');
    expect(tile.querySelector('svg')).toHaveClass('ic', 'ic-l');
    // A band's aside stands right before the angle.
    const aside = band.getByTestId('band-aside').parentElement!;
    expect(aside).toHaveClass('fold-aside');
    expect(aside.nextElementSibling).toHaveClass('fold-chevron');
    band.unmount();

    const card = renderFold({ variant: 'card', level: 3, icon: 'disk', aside: <span data-testid="ring">30 %</span> });
    expect(card.details).toHaveClass('fold', 'fold-card', 'tile');
    expect(card.details).not.toHaveClass('card');
    expect(card.summary.querySelector('.fold-icon')).toBeNull();
    expect(card.summary.firstElementChild).toHaveClass('fold-aside');
    expect(card.summary.firstElementChild).toContainElement(card.getByTestId('ring'));
  });

  it('puts heading.className, ref and tabIndex on the heading (P4)', () => {
    const ref = createRef<HTMLHeadingElement>();
    renderFold({ level: 3, variant: 'card', heading: { className: 'st-name', ref, tabIndex: -1 }, title: 'Zweite Platte' });
    const heading = screen.getByRole('heading', { level: 3, name: 'Zweite Platte' });
    expect(heading).toHaveClass('fold-title', 'st-name');
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(ref.current).toBe(heading);
  });

  it('without heading props the heading takes no tabindex', () => {
    renderFold();
    expect(screen.getByRole('heading', { level: 2 })).not.toHaveAttribute('tabindex');
  });
});
