import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markVmRestoreDone } from '../api.ts';
import { t } from '../strings.ts';
import { VmRestoreDoneDialog } from './VmRestoreDoneDialog.tsx';

vi.mock('../api.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api.ts')>()), markVmRestoreDone: vi.fn() }));
vi.mock('../session.tsx', () => ({ useSession: () => ({ refresh: vi.fn() }) }));

const onDone = vi.fn();
const onClose = vi.fn();

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe('VmRestoreDoneDialog', () => {
  it('button stays off until the name is typed', async () => {
    vi.mocked(markVmRestoreDone).mockResolvedValue();
    render(<VmRestoreDoneDialog uuid="u-1" name="Windows 11" onClose={onClose} onDone={onDone} />);
    const button = screen.getByRole('button', { name: t.vms.restoreDone.ok });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    expect(markVmRestoreDone).not.toHaveBeenCalled();
    const field = screen.getByRole('textbox', { name: t.vms.restoreDone.nameLabel });
    expect(screen.getByText(t.vms.restoreDone.confirm('Windows 11'))).toBeInTheDocument();
    await userEvent.type(field, 'Windows 1');
    await userEvent.click(button);
    expect(markVmRestoreDone).not.toHaveBeenCalled();
    await userEvent.type(field, '1');
    expect(button).not.toHaveAttribute('aria-disabled');
    await userEvent.click(button);
    expect(markVmRestoreDone).toHaveBeenCalledWith('u-1', 'Windows 11');
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('Enter in the field does nothing while the name is wrong', async () => {
    render(<VmRestoreDoneDialog uuid="u-1" name="Windows 11" onClose={onClose} onDone={onDone} />);
    await userEvent.type(screen.getByRole('textbox'), 'x{Enter}');
    expect(markVmRestoreDone).not.toHaveBeenCalled();
  });
});
