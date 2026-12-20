import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { de } from '../strings.de.ts';
import { SUPPORT_URL } from '../support.ts';
import { SupportLink } from './SupportLink.tsx';

const ADDRESS = 'https://www.paypal.com/donate/?hosted_button_id=EXAMPLE';

describe('SupportLink', () => {
  it('shows nothing while no address is set', () => {
    const { container } = render(<SupportLink url={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is a link to the address in a new tab, named by what it does, with its sentence', () => {
    render(<SupportLink url={ADDRESS} />);
    const link = screen.getByRole('link', { name: 'Projekt unterstützen (öffnet einen neuen Tab)' });
    expect(link).toHaveAttribute('href', ADDRESS);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link.closest('.shell-support')).toHaveAttribute('title', de.shell.supportHint);
  });

  it('asks nothing of the other site by itself: only the link names it', () => {
    const { container } = render(<SupportLink url={ADDRESS} />);
    expect(container.querySelector('img, script, iframe, form, link')).toBeNull();
    expect(container.innerHTML.split('paypal').length - 1).toBe(1);
  });

  it('says that paying is voluntary and buys nothing', () => {
    expect(de.shell.supportHint).toContain('kostenlos');
    expect(de.shell.supportHint).toContain('freiwillig');
  });

  it('ships without an address, or with an address of PayPal over https', () => {
    expect(SUPPORT_URL === null || /^https:\/\/(www\.)?paypal\.(com|me)\/\S+$/.test(SUPPORT_URL)).toBe(true);
  });
});
