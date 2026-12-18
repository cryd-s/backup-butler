import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ConnectTargetInput } from '../api.ts';
import type { ConnectMode } from '../components/TargetForm.tsx';

/**
 * The page's part in the tests of the forms in the mode `connect`: it holds the secret the form shows and hands
 * `open` through, as Connect.tsx does. `secretError` may be given to see how the field shows it.
 */
export function ConnectHarness(props: {
  open(target: ConnectTargetInput): Promise<boolean>;
  secretError?: string | null;
  children(connect: ConnectMode): ReactNode;
}): React.JSX.Element {
  const [secret, setSecret] = useState('');
  return <>{props.children({ secret, onSecret: setSecret, secretError: props.secretError ?? null, open: props.open })}</>;
}
