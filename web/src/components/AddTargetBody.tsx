import type { TargetView } from '@api';
import { useEffect, useRef, useState } from 'react';
import { t } from '../strings.ts';
import { GoogleDriveTargetForm } from './GoogleDriveTargetForm.tsx';
import { OneDriveTargetForm } from './OneDriveTargetForm.tsx';
import { RemoteTargetForm } from './RemoteTargetForm.tsx';
import { isHandledKind, KindChoice, kindForms, offeredKinds, TargetForm } from './TargetForm.tsx';

/** What kind of target „Ziel hinzufügen" makes. */
export type AddKind = keyof typeof t.settings.targets.addKinds;

/**
 * The content of „Ziel hinzufügen": the kind first, then its form, which starts afresh with each kind. In the dialog of
 * the settings and in the step „Ziele anlegen" of the assistant of the first start.
 */
export function AddTargetBody(props: {
  targets: TargetView[];
  /** The rhythm of the overall schedule, once known; the sentence about the defaults waits for it. */
  rhythm: string | null;
  onAdded(target: TargetView): void;
  onDone(): void;
  /** The target is being made: the kind cannot be switched. */
  busy: boolean;
  onBusy(busy: boolean): void;
  /** The kind chosen when the dialog opens (the state addTarget, T5.3); a kind that is not offered falls back to the first. */
  initialKind?: AddKind;
  /** False where the settings cannot be reached (the assistant of the first start): see GoogleDriveTargetForm. */
  accessLink?: boolean;
}) {
  const texts = t.settings.targets;
  /** The kinds whose form is offered (TargetForm.tsx), in their order. */
  const [addKinds] = useState<readonly AddKind[]>(offeredKinds);
  const [kind, setKind] = useState<AddKind>(() =>
    props.initialKind !== undefined && addKinds.includes(props.initialKind) ? props.initialKind : 'local',
  );
  /** The dialog is still the one the form was made in: a late answer closes no dialog opened since. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const note = props.rhythm === null ? undefined : texts.newTargetDefaults(props.rhythm);
  /** The form of a kind with a handler (USB-Platte, NAS oder PC, S3), from the file of its form. */
  const KindForm = isHandledKind(kind) ? kindForms()[kind].Form : null;
  return (
    <>
      <KindChoice kinds={addKinds} kind={kind} busy={props.busy} onChange={setKind} />
      {kind === 'local' ? (
        <TargetForm
          key="local"
          submitLabel={texts.addSubmit}
          note={note}
          onBusy={props.onBusy}
          onAdded={(target) => {
            props.onAdded(target);
            if (mounted.current) props.onDone();
          }}
        />
      ) : kind === 'onedrive' ? (
        <OneDriveTargetForm
          key="onedrive"
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
        />
      ) : kind === 'gdrive' ? (
        <GoogleDriveTargetForm
          key="gdrive"
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
          {...(props.accessLink === false ? { accessLink: false } : {})}
        />
      ) : kind === 'storagebox' || kind === 'sftp' ? (
        <RemoteTargetForm
          key={kind}
          kind={kind}
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
        />
      ) : KindForm === null ? null : (
        <KindForm
          key={kind}
          targets={props.targets}
          note={note}
          onAdded={props.onAdded}
          onDone={props.onDone}
          onBusy={props.onBusy}
        />
      )}
    </>
  );
}
