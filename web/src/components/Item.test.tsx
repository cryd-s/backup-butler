import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { Item, ItemList, type ItemProps } from './Item.tsx';

const base: ItemProps = {
  id: 'f1',
  name: 'Fotos',
  state: { icon: 'error', say: 'OneDrive fehlgeschlagen', sayClass: 'ov-when ov-when-error' },
  meta: { last: 'vor 9 Stunden', size: '412 GB' },
};

/** An entry that opens and closes itself, as a list that keeps the open ids does. */
function Toggling(props: Partial<ItemProps>) {
  const [open, setOpen] = useState(false);
  return (
    <ItemList label="Ordner">
      <Item {...base} more={<p>Der aufgeklappte Teil</p>} {...props} open={open} onToggle={() => setOpen(!open)} />
    </ItemList>
  );
}

describe('Item', () => {
  it('the name is a button with aria-expanded and aria-controls only when open', async () => {
    const user = userEvent.setup();
    render(<Toggling />);
    const button = screen.getByRole('button', { name: 'Fotos' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).not.toHaveAttribute('aria-controls');
    expect(button.querySelector('svg.it-arrow')).toHaveAttribute('aria-hidden', 'true');
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-controls', 'it-f1-more');
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).not.toHaveAttribute('aria-controls');
  });

  it('without more the name is text and there is no button', () => {
    const { container } = render(
      <ItemList>
        <Item {...base} tags="Beispiel" detail="alle 6 Unterordner" />
      </ItemList>,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('.it-title > .it-name')).toHaveTextContent('Fotos');
    expect(container.querySelector('.it-tags')).toHaveTextContent('Beispiel');
    expect(container.querySelector('p.it-detail')).toHaveTextContent('alle 6 Unterordner');
    expect(container.querySelector('.it-more')).toBeNull();
  });

  it('the state says words beside its shape', () => {
    const { container } = render(
      <ItemList>
        <Item {...base} />
      </ItemList>,
    );
    const say = container.querySelector('p.it-say')!;
    const shape = say.querySelector('svg.si')!;
    expect(shape).toHaveAttribute('data-kind', 'error');
    const words = say.querySelector('span.ov-when.ov-when-error')!;
    expect(words).toHaveTextContent('OneDrive fehlgeschlagen');
    // The words stand right after the shape, in the same line.
    expect(shape.nextElementSibling).toBe(words);
    expect(say).toHaveTextContent(/^OneDrive fehlgeschlagen$/);
  });

  it('the meta says Letztes Backup with the time and the size', () => {
    const { container } = render(
      <ItemList>
        <Item {...base} meta={{ last: 'vor 9 Stunden', size: t.overview.unknownSize, sizeTitle: 'Die Größe wird beim nächsten Backup gemessen.' }} />
      </ItemList>,
    );
    const meta = container.querySelector('p.it-meta')!;
    expect(meta.querySelector('.it-last')).toHaveTextContent('Letztes Backup vor 9 Stunden');
    const size = meta.querySelector('.it-size')!;
    expect(size).toHaveTextContent(t.overview.unknownSize);
    expect(size).toHaveAttribute('title', 'Die Größe wird beim nächsten Backup gemessen.');
    expect(meta).toHaveTextContent(`Letztes Backup vor 9 Stunden ${t.overview.unknownSize}`);
  });

  it('the meta leaves out the time when last is null', () => {
    const { container } = render(
      <ItemList>
        <Item {...base} meta={{ last: null, size: '412 GB' }} />
      </ItemList>,
    );
    const meta = container.querySelector('p.it-meta')!;
    expect(meta.querySelector('.it-last')).toBeNull();
    expect(meta).not.toHaveTextContent('Letztes Backup');
    expect(meta.querySelector('.it-size')).toHaveTextContent('412 GB');
    expect(meta.querySelector('.it-size')).not.toHaveAttribute('title');
  });

  it('an unknown size keeps its dash and is marked, so the narrow layout can leave it out', () => {
    const { container } = render(
      <ItemList>
        <Item {...base} id="a" meta={{ last: null, size: t.overview.unknownSize }} />
        <Item {...base} id="b" meta={{ last: null, size: '412 GB' }} />
      </ItemList>,
    );
    const [unknown, known] = [...container.querySelectorAll('.it-size')];
    expect(unknown).toHaveTextContent(t.overview.unknownSize);
    expect(unknown).toHaveClass('it-size-none');
    expect(known).not.toHaveClass('it-size-none');
  });

  it('open shows the part aria-controls names', async () => {
    const user = userEvent.setup();
    const { container } = render(<Toggling id="ordner/mit leerzeichen" />);
    expect(container.querySelector('.it-more')).toBeNull();
    expect(screen.queryByText('Der aufgeklappte Teil')).toBeNull();
    const button = screen.getByRole('button', { name: 'Fotos' });
    await user.click(button);
    const id = button.getAttribute('aria-controls')!;
    expect(id).toBe('it-ordner-mit-leerzeichen-more');
    const more = document.getElementById(id)!;
    expect(more).toHaveClass('it-more');
    expect(within(more).getByText('Der aufgeklappte Teil')).toBeInTheDocument();
    expect(container.querySelector('li.it')).toHaveClass('it-open-state');
  });

  it('the entry carries data-item-id', () => {
    const { container } = render(
      <ItemList label="Ordner">
        <Item {...base} id="c-Nextcloud" alert={<p role="alert">Starten fehlgeschlagen</p>} extra={<p>Streifen</p>} />
      </ItemList>,
    );
    const list = screen.getByRole('list', { name: 'Ordner' });
    expect(list).toHaveClass('it-list');
    const entry = within(list).getByRole('listitem');
    expect(entry).toHaveAttribute('data-item-id', 'c-Nextcloud');
    expect(entry).toHaveClass('it');
    expect(entry).not.toHaveClass('it-open-state');
    // The alert stands under the head, then the strip.
    expect(container.querySelector('.it-head + [role="alert"] + .it-extra')).toHaveTextContent('Streifen');
  });

  describe('the targets under the state (Etappe 17)', () => {
    const targets: NonNullable<ItemProps['targets']> = {
      label: 'Ziele',
      list: [
        { id: 't1', name: 'Lokale Platte', kind: 'ok', say: 'in Ordnung' },
        { id: 't2', name: 'OneDrive', kind: 'error', say: 'fehlgeschlagen' },
      ],
    };

    it('names each target with the shape of its state in the head, without opening the entry', () => {
      render(
        <ItemList>
          <Item {...base} more={<p>Der aufgeklappte Teil</p>} targets={targets} />
        </ItemList>,
      );
      const line = document.querySelector<HTMLElement>('.it-head > p.it-targets')!;
      // After the state and before the meta: narrow, the targets stand under the state.
      expect(line.previousElementSibling).toHaveClass('it-say');
      expect(line.nextElementSibling).toHaveClass('it-meta');
      // One line of text, no list: the list of the entries keeps one item per entry.
      expect(screen.getAllByRole('listitem')).toHaveLength(1);
      // Read out as one sentence; the name of the line, the words of a state and the commas are not seen.
      expect(line).toHaveTextContent('Ziele: Lokale Platte: in Ordnung, OneDrive: fehlgeschlagen', { normalizeWhitespace: false });
      expect(within(line).getByText('Ziele:', { exact: false })).toHaveClass('ov-visually-hidden');
      const marks = [...line.querySelectorAll<HTMLElement>('.it-target')];
      // The words of the state are read out and stand in the tooltip; seen are the shape and the name.
      expect(marks.map((mark) => mark.textContent)).toEqual(['Lokale Platte: in Ordnung', 'OneDrive: fehlgeschlagen']);
      expect(marks.map((mark) => mark.getAttribute('title'))).toEqual(['Lokale Platte: in Ordnung', 'OneDrive: fehlgeschlagen']);
      expect(marks.map((mark) => mark.querySelector('svg.si')?.getAttribute('data-kind'))).toEqual(['ok', 'error']);
      expect(within(marks[1]!).getByText('OneDrive')).toHaveClass('it-target-name');
      expect(within(marks[1]!).getByText(': fehlgeschlagen')).toHaveClass('ov-visually-hidden');
      expect(screen.queryByText('Der aufgeklappte Teil')).not.toBeInTheDocument();
    });

    it('draws no list without targets', () => {
      const { container, rerender } = render(
        <ItemList>
          <Item {...base} />
        </ItemList>,
      );
      expect(container.querySelector('.it-targets')).toBeNull();
      rerender(
        <ItemList>
          <Item {...base} targets={{ label: 'Ziele', list: [] }} />
        </ItemList>,
      );
      expect(container.querySelector('.it-targets')).toBeNull();
    });
  });
});
