import type { TargetView } from '@api';
import { useEffect, useRef } from 'react';
import { addKindTarget } from '../api.ts';
import { t } from '../strings.ts';
import { TargetForm, type KindFormProps } from './TargetForm.tsx';

// USB-Platte (Ziele außerhalb, Teil 4): the form of a local folder with the words of a USB-Platte (t.usbForm): the
// name „USB-Platte", „Ordner auf der USB-Platte" with its hint, the folder choice on the server beginning at
// /mnt/disks. It sends addKindTarget({ kind: 'usb', name, location }); a refusal stands at the name or at the folder
// as in the local form (usb_not_on_disk comes with the field location).

/** „Ziel hinzufügen" lists „USB-Platte". */
export const offered: boolean = true;

/** The folder below the server's root where Unassigned Devices mounts its disks. */
const DISKS = 'disks';

function addUsb(name: string, location: string): Promise<TargetView> {
  return addKindTarget({ kind: 'usb', name, location });
}

export function UsbTargetForm(props: KindFormProps): React.JSX.Element {
  /** False once the form is gone: the target is still handed over, but no dialog opened since is closed. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  return (
    <TargetForm
      submitLabel={t.settings.targets.addSubmit}
      note={props.note}
      onBusy={props.onBusy}
      connect={props.connect}
      pathKind={{
        add: addUsb,
        connectInput: (name, location) => ({ kind: 'usb', name, location }),
        defaultName: t.usbForm.defaultName,
        folder: t.usbForm.folder,
        folderHint: t.usbForm.folderHint,
        startIn: DISKS,
      }}
      onAdded={(target) => {
        props.onAdded(target);
        if (alive.current) props.onDone();
      }}
    />
  );
}
