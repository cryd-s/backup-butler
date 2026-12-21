import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hint } from './Hint.tsx';

afterEach(cleanup);

const words = () => document.querySelector('.hint-words');
const sleep = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function renderWithAction(onClick = vi.fn(), extra = false) {
  render(
    <>
      <button type="button">davor</button>
      <Hint
        kind="warn"
        texts={[{ text: 'Kein Pfad angehakt.', action: { label: 'Ist in Ordnung', onClick } }, ...(extra ? ['Noch eine Zeile.'] : [])]}
      />
      <button type="button">dahinter</button>
    </>,
  );
  return { onClick, sign: screen.getByRole('button', { name: /Kein Pfad angehakt/ }) };
}

describe('Hint without an action', () => {
  it('shows with the focus, goes with it, takes no click and has no button in it', () => {
    render(<Hint kind="info" texts={['Nur ein Hinweis.']} />);
    const sign = screen.getByRole('button', { name: /Nur ein Hinweis/ });
    expect(words()).toBeNull();
    act(() => sign.focus());
    expect(words()).toHaveTextContent('Nur ein Hinweis.');
    expect(words()).toHaveAttribute('aria-hidden', 'true');
    expect(words()!.querySelector('button')).toBeNull();
    act(() => sign.blur());
    expect(words()).toBeNull();
  });

  it('closes at once when the pointer leaves', async () => {
    render(<Hint kind="info" texts={['Nur ein Hinweis.']} />);
    const sign = screen.getByRole('button', { name: /Nur ein Hinweis/ });
    await userEvent.hover(sign);
    expect(words()).not.toBeNull();
    await userEvent.unhover(sign);
    expect(words()).toBeNull();
  });
});

describe('Hint with an action', () => {
  it('keeps the name of the sign the note, and names the button by its label', async () => {
    const { sign } = renderWithAction();
    expect(sign).toHaveAccessibleName(/^Wichtig:\s*Kein Pfad angehakt\.$/);
    await userEvent.hover(sign);
    expect(screen.getByRole('button', { name: 'Ist in Ordnung' })).toBeInTheDocument();
    expect(words()).not.toHaveAttribute('aria-hidden');
  });

  it('lets the pointer move from the sign into the bubble, and closes after it left both', async () => {
    const { sign } = renderWithAction();
    await userEvent.hover(sign);
    await userEvent.unhover(sign);
    expect(words()).not.toBeNull();
    await userEvent.hover(words() as HTMLElement);
    await sleep(300);
    expect(words()).not.toBeNull();
    await userEvent.unhover(words() as HTMLElement);
    await sleep(300);
    expect(words()).toBeNull();
  });

  it('closes after the grace when the pointer leaves the sign and goes nowhere', async () => {
    const { sign } = renderWithAction();
    await userEvent.hover(sign);
    await userEvent.unhover(sign);
    await sleep(300);
    expect(words()).toBeNull();
  });

  it('a click on the sign keeps the bubble until a click outside', async () => {
    const { sign } = renderWithAction();
    await userEvent.click(sign);
    await userEvent.unhover(sign);
    await sleep(300);
    expect(words()).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'dahinter' }));
    expect(words()).toBeNull();
  });

  it('a click on the sign keeps the bubble until Escape', async () => {
    const { sign } = renderWithAction();
    await userEvent.click(sign);
    await userEvent.unhover(sign);
    await sleep(300);
    expect(words()).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(words()).toBeNull();
  });

  it('runs the action with Enter, and then closes', async () => {
    const { onClick, sign } = renderWithAction();
    act(() => sign.focus());
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Ist in Ordnung' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(words()).toBeNull();
  });

  it('runs the action with Space', async () => {
    const { onClick, sign } = renderWithAction();
    act(() => sign.focus());
    await userEvent.tab();
    await userEvent.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(words()).toBeNull();
  });

  it('runs the action with a click and closes', async () => {
    const { onClick, sign } = renderWithAction();
    await userEvent.hover(sign);
    await userEvent.click(screen.getByRole('button', { name: 'Ist in Ordnung' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(words()).toBeNull();
  });

  it('Escape in the bubble closes it and returns the focus to the sign, which does not open it again', async () => {
    const { sign } = renderWithAction();
    act(() => sign.focus());
    await userEvent.tab();
    await userEvent.keyboard('{Escape}');
    expect(words()).toBeNull();
    expect(sign).toHaveFocus();
  });

  it('Shift+Tab from the first button returns to the sign, the bubble stays', async () => {
    const { sign } = renderWithAction();
    act(() => sign.focus());
    await userEvent.tab();
    await userEvent.tab({ shift: true });
    expect(sign).toHaveFocus();
    expect(words()).not.toBeNull();
  });

  it('Tab from the last button closes the bubble and returns to the sign', async () => {
    const { sign } = renderWithAction(vi.fn(), true);
    act(() => sign.focus());
    await userEvent.tab();
    await userEvent.tab();
    expect(words()).toBeNull();
    expect(sign).toHaveFocus();
  });

  it('Tab from the sign with the bubble closed moves on as usual', async () => {
    const { sign } = renderWithAction();
    act(() => sign.focus());
    await userEvent.keyboard('{Escape}');
    expect(words()).toBeNull();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'dahinter' })).toHaveFocus();
  });

  // Safari and the browsers of iPhone and iPad give a button no focus on a press: the sign then loses the focus to
  // nothing (no relatedTarget) before the click arrives. The bubble must still be there for it.
  it('a press on its button that moves no focus there still runs the action', async () => {
    const { onClick, sign } = renderWithAction();
    await userEvent.click(sign);
    const action = screen.getByRole('button', { name: 'Ist in Ordnung' });
    fireEvent.pointerDown(action);
    fireEvent.blur(sign);
    expect(words()).not.toBeNull();
    fireEvent.click(action);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(words()).toBeNull();
  });

  it('a press on the words of the bubble keeps it; the next press outside closes it', async () => {
    const { sign } = renderWithAction();
    await userEvent.click(sign);
    fireEvent.pointerDown(words()!.querySelector('p')!);
    fireEvent.blur(sign);
    expect(words()).not.toBeNull();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'dahinter' }));
    expect(words()).toBeNull();
  });

  it('a press in the bubble counts only for the focus it takes: later the focus leaving the sign closes it', async () => {
    const { sign } = renderWithAction();
    await userEvent.click(sign);
    await userEvent.tab();
    const action = screen.getByRole('button', { name: 'Ist in Ordnung' });
    expect(action).toHaveFocus();
    fireEvent.pointerDown(action);
    await userEvent.tab({ shift: true });
    expect(sign).toHaveFocus();
    expect(words()).not.toBeNull();
    act(() => screen.getByRole('button', { name: 'davor' }).focus());
    expect(words()).toBeNull();
  });

  it('the focus lost to nothing without a press in the bubble closes it, as before', async () => {
    const { sign } = renderWithAction();
    await userEvent.click(sign);
    fireEvent.blur(sign);
    expect(words()).toBeNull();
  });

  it('closes when the focus leaves the bubble for somewhere else', async () => {
    const { sign } = renderWithAction();
    act(() => sign.focus());
    await userEvent.tab();
    act(() => screen.getByRole('button', { name: 'dahinter' }).focus());
    expect(words()).toBeNull();
  });
});

// 21.12.2026: a scroll right after the words appeared took them away again: a focus that scrolls the sign into view, a
// click just after the page moved. The words now stay with their sign and go only when the sign is out of sight.
describe('Hint while the page moves under it', () => {
  /** jsdom lays nothing out: the element says where it stands. */
  function standAt(element: Element, top: number, height = 16): void {
    element.getBoundingClientRect = () =>
      ({ left: 100, right: 116, top, bottom: top + height, width: 16, height, x: 100, y: top, toJSON: () => ({}) }) as DOMRect;
  }
  const top = () => (words() as HTMLElement | null)?.style.top;

  it('the words follow the sign when the page scrolls', () => {
    render(<Hint kind="info" texts={['Nur ein Hinweis.']} />);
    const sign = screen.getByRole('button', { name: /Nur ein Hinweis/ });
    standAt(sign, 300);
    act(() => sign.focus());
    expect(top()).toBe('322px');
    standAt(sign, 120);
    fireEvent.scroll(window);
    expect(top()).toBe('142px');
  });

  it('the words go once the sign has left the window, above or below', () => {
    render(<Hint kind="info" texts={['Nur ein Hinweis.']} />);
    const sign = screen.getByRole('button', { name: /Nur ein Hinweis/ });
    standAt(sign, 300);
    act(() => sign.focus());
    standAt(sign, -40);
    fireEvent.scroll(window);
    expect(words()).toBeNull();
    act(() => sign.blur());
    act(() => sign.focus());
    expect(words()).not.toBeNull();
    standAt(sign, window.innerHeight + 5);
    fireEvent.scroll(window);
    expect(words()).toBeNull();
  });

  it('a bubble kept by a click follows too, and the click after it still closes it', async () => {
    const { sign } = renderWithAction();
    standAt(sign, 300);
    await userEvent.click(sign);
    standAt(sign, 200);
    fireEvent.scroll(window);
    expect(top()).toBe('222px');
    expect(screen.getByRole('button', { name: 'Ist in Ordnung' })).toBeInTheDocument();
    await userEvent.click(sign);
    expect(words()).toBeNull();
  });

  it('the words go when a list that scrolls moves the sign out of its own frame', () => {
    render(
      <div data-testid="frame">
        <Hint kind="info" texts={['Nur ein Hinweis.']} />
      </div>,
    );
    const frame = screen.getByTestId('frame');
    const sign = screen.getByRole('button', { name: /Nur ein Hinweis/ });
    standAt(frame, 200, 300);
    standAt(sign, 300);
    act(() => sign.focus());
    // Still inside the frame (200 to 500): the words follow.
    standAt(sign, 220);
    fireEvent.scroll(frame);
    expect(top()).toBe('242px');
    // Above the frame, though still in the window: out of sight.
    standAt(sign, 150);
    fireEvent.scroll(frame);
    expect(words()).toBeNull();
  });

  it('the words follow when the window changes its size', () => {
    render(<Hint kind="info" texts={['Nur ein Hinweis.']} />);
    const sign = screen.getByRole('button', { name: /Nur ein Hinweis/ });
    standAt(sign, 300);
    act(() => sign.focus());
    standAt(sign, 340);
    fireEvent(window, new Event('resize'));
    expect(top()).toBe('362px');
  });
});
