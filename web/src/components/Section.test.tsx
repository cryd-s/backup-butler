import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Section, openSection } from './Section.tsx';

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Section', () => {
  // Stage 12: his words of 13.12.2026, „standard gemäß bitte eingeklappt“.
  it('is closed on a first visit and shows title, summary and aside; a click opens it and the browser remembers', async () => {
    render(
      <Section id="folders" title="Ordner" summary="2 von 3 gesichert" aside="Täglich 03:00 nach Hetzner">
        <p>ROW</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: /Ordner/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('heading', { level: 2, name: /Ordner/ })).toBeInTheDocument();
    expect(screen.getByText('2 von 3 gesichert')).toBeVisible();
    expect(screen.getByText('Täglich 03:00 nach Hetzner')).toBeVisible();
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
    // Looking at it stores nothing: the default stays the default.
    expect(localStorage.getItem('ub.section.folders')).toBeNull();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('ROW')).toBeVisible();
    expect(localStorage.getItem('ub.section.folders')).toBe('open');
  });

  it('every kind is closed on a first visit', () => {
    render(
      <>
        <Section id="folders" title="Ordner" summary=""><p>FOLDERS</p></Section>
        <Section id="docker" title="Docker" summary=""><p>DOCKER</p></Section>
        <Section id="vms" title="VMs" summary=""><p>VMS</p></Section>
      </>,
    );
    for (const name of ['Ordner', 'Docker', 'VMs']) expect(screen.getByRole('button', { name })).toHaveAttribute('aria-expanded', 'false');
    for (const text of ['FOLDERS', 'DOCKER', 'VMS']) expect(screen.queryByText(text)).not.toBeInTheDocument();
  });

  it('a browser that remembers it open shows it open', () => {
    localStorage.setItem('ub.section.docker', 'open');
    render(<Section id="docker" title="Docker" summary=""><p>ROW</p></Section>);
    expect(screen.getByRole('button', { name: 'Docker' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('ROW')).toBeVisible();
  });

  it('startOpen opens it on a first visit and stores nothing', () => {
    render(<Section id="folders" title="Ordner" summary="" startOpen><p>ROW</p></Section>);
    expect(screen.getByRole('button', { name: 'Ordner' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('ROW')).toBeVisible();
    expect(localStorage.getItem('ub.section.folders')).toBeNull();
  });

  it('startOpen does not open what the browser remembers closed', () => {
    localStorage.setItem('ub.section.folders', 'closed');
    render(<Section id="folders" title="Ordner" summary="" startOpen><p>ROW</p></Section>);
    expect(screen.getByRole('button', { name: 'Ordner' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
  });

  it('puts aside and action beside the toggle, and keeps them when closed', async () => {
    localStorage.setItem('ub.section.folders', 'open');
    const onChange = vi.fn();
    render(
      <Section
        id="folders"
        title="Ordner"
        summary=""
        aside="Nur von Hand, noch kein Ziel"
        action={<button type="button" onClick={onChange}>ändern</button>}
      >
        <p>ROW</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: 'Ordner' });
    const change = screen.getByRole('button', { name: 'ändern' });
    expect(toggle).not.toContainElement(change);
    expect(toggle).not.toContainElement(screen.getByText('Nur von Hand, noch kein Ziel'));
    await userEvent.click(change);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(toggle);
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
    expect(screen.getByText('Nur von Hand, noch kein Ziel')).toBeVisible();
    expect(screen.getByRole('button', { name: 'ändern' })).toBeVisible();
  });

  it('collapses, remembers and restores', async () => {
    localStorage.setItem('ub.section.docker', 'open');
    const ui = <Section id="docker" title="Docker" summary="3 von 4 gesichert"><p>ROW</p></Section>;
    const { unmount } = render(ui);
    expect(screen.getByText('ROW')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: /Docker/ }));
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
    expect(screen.getByText('3 von 4 gesichert')).toBeVisible();
    expect(localStorage.getItem('ub.section.docker')).toBe('closed');
    unmount();
    render(ui);
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Docker/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens again and remembers that too', async () => {
    localStorage.setItem('ub.section.vms', 'closed');
    render(<Section id="vms" title="VMs" summary=""><p>ROW</p></Section>);
    await userEvent.click(screen.getByRole('button', { name: /VMs/ }));
    expect(screen.getByText('ROW')).toBeVisible();
    expect(localStorage.getItem('ub.section.vms')).toBe('open');
  });

  it('can be toggled with the keyboard', async () => {
    render(<Section id="vms" title="VMs" summary=""><p>ROW</p></Section>);
    screen.getByRole('button', { name: /VMs/ }).focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByText('ROW')).toBeVisible();
    await userEvent.keyboard(' ');
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
  });

  it('still works when storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<Section id="vms" title="VMs" summary=""><p>ROW</p></Section>);
    const toggle = screen.getByRole('button', { name: /VMs/ });
    await userEvent.click(toggle);
    expect(screen.getByText('ROW')).toBeVisible();
    await userEvent.click(toggle);
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
  });

  it('is closed when storage cannot be read, as on a first visit, and still opens', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<Section id="vms" title="VMs" summary=""><p>ROW</p></Section>);
    expect(screen.queryByText('ROW')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /VMs/ }));
    expect(screen.getByText('ROW')).toBeVisible();
  });

  it('startOpen opens it when storage cannot be read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<Section id="folders" title="Ordner" summary="" startOpen><p>ROW</p></Section>);
    expect(screen.getByText('ROW')).toBeVisible();
  });
});

describe('Section with attention', () => {
  it('attention error shows the error shape and Bitte ansehen in the head', () => {
    const { container } = render(
      <Section id="docker" title="Docker" summary="3 von 4 gesichert" attention="error">
        <p>ROW</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: /^Docker.*Bitte ansehen$/ });
    const sign = toggle.querySelector('.sec-attention')!;
    expect(sign).toHaveClass('ov-when', 'ov-when-error');
    expect(sign).toHaveTextContent(/^Bitte ansehen$/);
    expect(sign.querySelector('svg')).toHaveAttribute('data-kind', 'error');
    // Behind the title and the summary.
    expect(toggle.querySelector('.ov-summary + .sec-attention')).toBe(sign);
    expect(container.querySelectorAll('.sec-attention')).toHaveLength(1);
  });

  it('attention warning shows the warning shape', () => {
    render(
      <Section id="vms" title="VMs" summary="" attention="warning">
        <p>ROW</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: /^VMs.*Bitte ansehen$/ });
    const sign = toggle.querySelector('.sec-attention')!;
    expect(sign).toHaveClass('ov-when', 'ov-when-warning');
    expect(sign.querySelector('svg')).toHaveAttribute('data-kind', 'warning');
    expect(toggle.querySelector('.ov-section-title + .sec-attention')).toBe(sign);
  });

  it('without attention the head is as before', () => {
    const { container } = render(
      <Section id="docker" title="Docker" summary="3 von 4 gesichert">
        <p>ROW</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: /^Docker.*gesichert$/ });
    expect(container.querySelector('.sec-attention')).toBeNull();
    expect(container.querySelector('svg.si')).toBeNull();
    // Stage 11 (T4.9): the tile of the kind first, the angle last.
    expect([...toggle.children].map((child) => child.getAttribute('class'))).toEqual(['ov-section-icon', 'ov-section-title', 'ov-summary', 'ov-chevron']);
    expect(toggle.querySelector('.ov-section-icon')).toHaveAttribute('aria-hidden', 'true');
  });

  it('the count has its shape beside it when summaryShape is given', () => {
    render(
      <Section id="docker" title="Docker" summary="4 von 4 gesichert" summaryShape="ok">
        <p>ROW</p>
      </Section>,
    );
    const summary = screen.getByRole('button', { name: /^Docker/ }).querySelector('.ov-summary')!;
    expect(summary.querySelector('svg.si')).toHaveAttribute('data-kind', 'ok');
    expect(summary).toHaveTextContent(/^4 von 4 gesichert$/);
  });
});

describe('Section, stage 11 (T4.9)', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('Ordner is a Section, closed without a stored value (stage 12), its key ub.section.folders', async () => {
    render(
      <Section id="folders" title="Ordner" summary="">
        <p>ROW</p>
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: 'Ordner' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(localStorage.getItem('ub.section.folders')).toBeNull();
    await userEvent.click(toggle);
    expect(localStorage.getItem('ub.section.folders')).toBe('open');
    await userEvent.click(toggle);
    expect(localStorage.getItem('ub.section.folders')).toBe('closed');
  });

  it('location.hash #bereich-docker opens Docker on a first visit too, and only Docker', () => {
    window.history.replaceState(null, '', '/#bereich-docker');
    render(
      <>
        <Section id="docker" title="Docker" summary="">
          <p>DOCKER</p>
        </Section>
        <Section id="vms" title="VMs" summary="">
          <p>VMS</p>
        </Section>
      </>,
    );
    expect(screen.getByText('DOCKER')).toBeInTheDocument();
    expect(localStorage.getItem('ub.section.docker')).toBe('open');
    expect(screen.queryByText('VMS')).not.toBeInTheDocument();
    expect(localStorage.getItem('ub.section.vms')).toBeNull();
  });

  it('ub:open-section opens a group that is closed only by default', () => {
    render(
      <Section id="docker" title="Docker" summary="">
        <p>DOCKER</p>
      </Section>,
    );
    expect(screen.queryByText('DOCKER')).not.toBeInTheDocument();
    act(() => {
      openSection('docker');
    });
    expect(screen.getByText('DOCKER')).toBeInTheDocument();
    expect(localStorage.getItem('ub.section.docker')).toBe('open');
  });

  it('the outer section has id bereich-<kind>; ub:open-section opens it and stores it', () => {
    localStorage.setItem('ub.section.docker', 'closed');
    localStorage.setItem('ub.section.vms', 'closed');
    const { container } = render(
      <>
        <Section id="docker" title="Docker" summary="">
          <p>DOCKER</p>
        </Section>
        <Section id="vms" title="VMs" summary="">
          <p>VMS</p>
        </Section>
      </>,
    );
    expect([...container.querySelectorAll('section')].map((section) => section.id)).toEqual(['bereich-docker', 'bereich-vms']);
    expect(screen.queryByText('DOCKER')).not.toBeInTheDocument();
    act(() => {
      openSection('docker');
    });
    expect(screen.getByText('DOCKER')).toBeInTheDocument();
    expect(localStorage.getItem('ub.section.docker')).toBe('open');
    // Only the kind asked for.
    expect(screen.queryByText('VMS')).not.toBeInTheDocument();
    expect(localStorage.getItem('ub.section.vms')).toBe('closed');
    // The event as the map sends it.
    act(() => {
      window.dispatchEvent(new CustomEvent('ub:open-section', { detail: 'vms' }));
    });
    expect(screen.getByText('VMS')).toBeInTheDocument();
  });

  it('location.hash #bereich-docker opens Docker when the page loads', () => {
    localStorage.setItem('ub.section.docker', 'closed');
    localStorage.setItem('ub.section.vms', 'closed');
    window.history.replaceState(null, '', '/#bereich-docker');
    render(
      <>
        <Section id="docker" title="Docker" summary="">
          <p>DOCKER</p>
        </Section>
        <Section id="vms" title="VMs" summary="">
          <p>VMS</p>
        </Section>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Docker' })).toHaveAttribute('aria-expanded', 'true');
    expect(localStorage.getItem('ub.section.docker')).toBe('open');
    expect(screen.getByRole('button', { name: 'VMs' })).toHaveAttribute('aria-expanded', 'false');
  });

  // M7 of review B1: the group appears only after the overview has loaded, when the browser has given up scrolling to
  // the address; the group scrolls itself into view, once.
  it('location.hash #bereich-docker also scrolls to Docker, once, not on later renders', () => {
    const scrolled: Element[] = [];
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push(this);
    };
    window.history.replaceState(null, '', '/#bereich-docker');
    try {
      const page = (summary: string) => (
        <>
          <Section id="docker" title="Docker" summary={summary}>
            <p>DOCKER</p>
          </Section>
          <Section id="vms" title="VMs" summary={summary}>
            <p>VMS</p>
          </Section>
        </>
      );
      const view = render(page('1 von 2 gesichert'));
      expect(scrolled.map((element) => element.id)).toEqual(['bereich-docker']);
      view.rerender(page('2 von 2 gesichert'));
      act(() => {
        window.dispatchEvent(new CustomEvent('ub:open-section', { detail: 'docker' }));
      });
      expect(scrolled).toHaveLength(1);
    } finally {
      Element.prototype.scrollIntoView = before;
      window.history.replaceState(null, '', '/');
    }
  });
});
