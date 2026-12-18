import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { More } from './More.tsx';

describe('More', () => {
  it('More is a details.more with the summary Mehr dazu; its content stays in the DOM', async () => {
    const { container } = render(
      <More>
        <p>Ein Absatz, den nur manche brauchen.</p>
      </More>,
    );
    const details = container.querySelector('details')!;
    expect(container.children).toHaveLength(1);
    expect(details).toHaveClass('more');
    expect(details).not.toHaveAttribute('open');
    const summary = details.querySelector(':scope > summary')!;
    expect(summary).toHaveTextContent(/^Mehr dazu$/);
    expect(summary.textContent).toBe(t.common.moreAbout);
    // The angle turns like the one of a Fold: small, hidden from screen readers.
    const angle = summary.querySelector('svg')!;
    expect(angle).toHaveAttribute('data-icon', 'chevron');
    expect(angle).toHaveClass('ic', 'ic-s');
    expect(angle).toHaveAttribute('aria-hidden', 'true');
    // Closed, the paragraph is there all the same, so the browser's search finds it.
    expect(details).toHaveTextContent('Ein Absatz, den nur manche brauchen.');
    await userEvent.click(summary);
    expect(details).toHaveAttribute('open');
  });
});
