import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Brand } from './Brand.tsx';

describe('Brand', () => {
  it('shows the logo image with an empty alt', () => {
    const { container } = render(<Brand className="extra" />);
    const brand = container.querySelector('.shell-brand')!;
    expect(brand).toHaveClass('shell-brand', 'extra');
    const logo = brand.querySelector('img')!;
    expect(logo).toHaveClass('shell-brand-logo');
    expect(logo).toHaveAttribute('src', '/logo-128.png');
    expect(logo).toHaveAttribute('alt', '');
    expect(logo).toHaveAttribute('width', '34');
    expect(logo).toHaveAttribute('height', '34');
    expect(screen.getByText('Backup Butler')).toHaveClass('shell-brand-name');
    expect(container.querySelector('.shell-brand-mark')).toBeNull();
  });

  it('is 40 px on the setup and login pages', () => {
    const { container } = render(<Brand className="auth-brand" size={40} />);
    const logo = container.querySelector('img.shell-brand-logo')!;
    expect(logo).toHaveAttribute('width', '40');
    expect(logo).toHaveAttribute('height', '40');
  });
});
