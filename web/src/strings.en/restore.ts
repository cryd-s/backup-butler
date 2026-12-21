import type { SuggestionView } from '@api';
import type { Texts } from '../strings.de.ts';
import { minutesOf, pathStatusTexts, suggestionReason, wholeGoneAfter } from './base.ts';

export const restorePart: Pick<Texts, 'restorePage' | 'restore' | 'deleteStates' | 'docker'> = {
  /** The page of the app: its tabs and the tab „Docker“. Outside `restore`, which the program for the PC takes over whole. */
  restorePage: {
    tabs: { label: 'What you restore', folders: 'Folders', docker: 'Docker', vms: 'VMs' },
    containers: {
      lead: 'Select what should come back. Then you choose whether only the Unraid template comes back, or the data as well.',
      none: 'The app doesn’t back up any container yet.',
      selectAll: 'Select all',
      selected: (count: number) => `${count} selected`,
      fromLabel: (name: string) => `Destination for ${name}`,
      lastBackup: (when: string) => `last backup ${when}`,
      noBackup: 'no backup yet',
      files: 'Files …',
      filesOf: (name: string) => `Single files of ${name} …`,
      submit: 'Restore selected …',
      formerLink: 'Files of a removed container …',
      back: 'Back to all containers',
      dialog: {
        title: (count: number) => (count === 1 ? 'Restore container' : `Restore ${count} containers`),
        question: 'What should come back?',
        full: 'Docker with appdata',
        fullText:
          'The backed-up data returns to its place, and the Unraid template where it’s missing. The app renames what’s there today; it stays beside it as a safety copy.',
        template: 'Docker only',
        templateText: 'Only the Unraid template comes back, where it’s missing. The app stops no container and changes nothing about the data.',
        next: 'Continue',
        back: 'Back',
        checking: (done: number, count: number) => `The app is checking ${done} of ${count} …`,
        stateLabel: (name: string) => `Version of ${name}`,
        noState: 'This destination holds no version. Skipped.',
        templateLine: 'The template from this version comes back if it’s missing.',
        paths: (count: number, size: string) => (count === 1 ? `1 path, ${size}` : `${count} paths, ${size}`),
        running: 'Running: it’s stopped and started again afterwards.',
        stopped: 'It’s off and stays off.',
        gone: 'No longer exists in Docker: you add it again in Unraid afterwards.',
        group: (names: string) => `Stopped along with it: ${names}.`,
        noPaths: 'This version holds no data. Only the template comes back, if it’s missing.',
        short: 'Too little space to keep today’s data as a safety copy. Skipped.',
        shortHint: 'Without a safety copy it only works one at a time: “Files …” next to the container, then “Restore whole container …”.',
        skipped: 'Skipped.',
        confirm: (count: number) =>
          count === 1
            ? 'I want to restore this container. What’s in its places today is renamed, not deleted.'
            : `I want to restore these ${count} containers. What’s in their places today is renamed, not deleted.`,
        submitFull: (count: number) => (count === 1 ? 'Restore container' : `Restore ${count} containers`),
        submitTemplate: (count: number) => (count === 1 ? 'Bring template back' : `Bring ${count} templates back`),
        nothingLeft: 'None of the selected containers can be restored this way.',
        sending: (done: number, count: number) => `The app is queuing ${done} of ${count} …`,
        queued: 'Queued.',
        done: (count: number) =>
          count === 1
            ? 'The run is queued. Under “Log” you see how far it is.'
            : `${count} runs are queued. The app works through them one after another; under “Log” you see how far it is.`,
        unraidNext:
          'A container that no longer exists in Docker you add again in Unraid afterwards: “Apps”, “Previous Apps”. You can select several there and install them in one go.',
      },
    },
  },
  restore: {
    title: 'Restore', what: 'What', from: 'From', state: 'Version', former: 'Removed items …', formerTarget: 'In which destination?',
    /** An option among the removed folders: the name as in the state, and where the folder was. */
    formerOption: (name: string, path: string) => `${name} · formerly ${path}`,
    /** The target named for the removed folders holds states of none. */
    noFormer: 'This destination holds no versions of removed items.',
    /** The label of the list of removed entries (folders and containers). */
    formerEntry: 'Item',
    stateInfo: (size: string, added: string, n: number, target: string) =>
      n === 1 ? `${size} · ${added} new · the only version in ${target}` : `${size} · ${added} new · one of ${n} versions in ${target}`,
    /** `when` from formatStateTime(…, 'list'). */
    stateLabel: (when: string, size: string) => `${when} · ${size}`,
    noStates: 'There is no version of this in this destination yet.',
    noTargets: 'There is no backup of this yet.',
    unreachable: (target: string) => `${target} isn’t reachable right now. The app shows the versions there as soon as the destination is reachable again. Choose another destination until then.`,
    /** target_busy: a clean-up or a deletion works at the target, or another read holds its only place. */
    busy: (target: string) =>
      `Another access is running in ${target} right now (such as a download), or a clean-up or a deletion. Try again when it is done.`,
    /** target_timed_out, and a read of the target that ran out of time: built as `unreachable`. */
    timedOut: (target: string) => `${target} didn’t answer in time. Try again in a moment.`,
    /** target_unreachable inside a dialog: the states lie on the page behind it. */
    unreachableLater: (target: string) => `${target} isn’t reachable right now. Try again later.`,
    /** A reload of the states failed while a list is shown: the list stays, and the cause follows. */
    statesStale: 'The list of versions couldn’t be reloaded. It still shows the list from a moment ago.',
    /** The state the owner chose is no longer in the reloaded list: nothing of it is shown until he chooses. */
    stateGone: 'The version you chose no longer exists. Choose another version.',
    /** Beside the locked “Delete versions …” while the stale list is shown: the dialog would read no states. */
    deleteStatesStale: 'Deleting versions works only once the list is reloaded.',
    opening: (target: string) => `${target} is being opened … The first time, the app loads the directory of your backups, which can take a few minutes.`,
    openingHere: 'Loading …',
    search: 'Search in this version',
    /** The folder in quotation marks after a fixed noun (F-m22); `when` from formatStateTime(…, 'full'). */
    searchHits: (n: number, item: string, when: string) =>
      n === 0
        ? `No results in “${item}”, version from ${when}`
        : n === 1
          ? `1 result in “${item}”, version from ${when}`
          : `${n} results in “${item}”, version from ${when}`,
    searchTooMany: 'More than 500 results. Search more precisely.',
    selectAll: 'Select all', folder: 'Folder', link: 'Link', changed: (date: string) => `changed ${date}`,
    more: 'Show 500 more', tooMany: 'This folder has a lot of items. The list shows the first 20,000; use the search.',
    /** Beside an entry whose name holds a control character: the server takes no such path alone. */
    unpickable: 'The app can’t restore this name on its own, only with the folder above it.',
    picked: (n: number) => `${n} selected`,
    /** Beside “Select all” while more entries of the folder can be loaded. */
    pickedOf: (n: number, total: number) => `${n} of ${total} selected`,
    download: 'Download', downloadOne: 'Downloading works for exactly one file or folder.',
    toFolder: 'To another folder …', toOriginal: 'To the original place …', deleteStates: 'Delete versions …',
    pathsTooMany: 'Choose at most 1000 items or the folder above them.',
    /** What is picked, for the dialogs. */
    selection: (files: number, folders: number) =>
      [files === 1 ? '1 file' : files > 1 ? `${files} files` : '', folders === 1 ? '1 folder' : folders > 1 ? `${folders} folders` : '']
        .filter(Boolean)
        .join(' and '),
    everything: 'Everything',
    newFolder: {
      title: 'To another folder', submit: 'Restore',
      /** `name` as the browser works it out: the server names it in its own time zone, and adds ` 2` to a name that exists. */
      text: (name: string) =>
        `Choose a folder. The app creates a new folder in it, named after the folder and the version, such as “${name}”, and restores everything into it. Its exact name is in the log afterward.`,
      insideBackedUp: (folder: string) => `This folder is inside the backed-up folder “${folder}”. The restored copy is included in the next backup.`,
      /** The name of the new folder as the server makes it; `stamp` from formatFolderStamp. */
      name: (item: string, stamp: string) => `${item} (version ${stamp})`,
    },
    original: {
      title: 'Back to the original place', submit: 'Restore', reload: 'Reload preview',
      what: (selection: string, item: string, when: string) => `${selection} from “${item}”, version from ${when}`,
      where: (place: string) => `to ${place}, everything in its place inside it.`,
      looked: 'The app has looked at what is already there:',
      missing: (n: number) => (n === 0 ? 'None is missing there.' : n === 1 ? '1 file is missing there and comes back.' : `${n} files are missing there and come back.`),
      other: (n: number) =>
        n === 0 ? 'None exists there as a different copy.' : n === 1 ? '1 file exists there as a different copy:' : `${n} files exist there as a different copy:`,
      otherRow: (size: string, when: string) => `there: ${size}, changed ${when}`,
      otherMore: (n: number) => `and ${n} more`,
      same: (n: number) => (n === 0 ? 'None is already there exactly as it is.' : n === 1 ? '1 file is already there exactly as it is.' : `${n} files are already there exactly as they are.`),
      question: 'What should happen to files that already exist there?',
      keep: 'Keep them. Restore only what is missing.',
      replace: (day: string) => `Replace them with the copy from ${day}. The current copy is gone afterward, unless it is in a later version.`,
      nothingDeleted: 'Nothing is deleted: files that weren’t in the version stay where they are.',
      unsure: 'If you aren’t sure, restore to another folder instead.',
      /** Under the choice, only with “Replace”. */
      replaceExact: 'Exactly what is shown here is replaced. If something there has changed before the start, the app replaces nothing and tells you.',
      /**
       * One per path left out (Q2, I3), already in the dialog: a link or a change of kind at the path, on the way to it or
       * anywhere in it.
       */
      skipped: (path: string) =>
        `The app skips ${path}: there, on the way there or inside it is a link, or something there is of a different kind than in the version. Select single files from it or restore it to another folder.`,
      previewFailed: 'The app couldn’t look at what is already there, so “Replace” isn’t offered. If it can’t look while restoring either, it restores nothing and says so in the log. In that case, use “To another folder”.',
      tooManyToReplace: 'There are too many different copies there to check one by one. The app restores only what is missing.',
      placeMissing: (place: string) => `The folder ${place} no longer exists. The app creates it again, with the owner and permissions of the folder above it.`,
    },
    /** The folder in quotation marks after a fixed noun (F-m22). */
    running: (item: string, target: string, percent: string) => `Restore is running: “${item}”${target === '' ? '' : ` from ${target}`}, ${percent}`,
    /** As `running`, while restic has not yet told how far it is. */
    runningNoPercent: (item: string, target: string) => `Restore is running: “${item}”${target === '' ? '' : ` from ${target}`}`,
    waiting: 'Waiting until the work before it is done.',
    done: (files: number, place: string, kept: number) =>
      `Done: ${files === 1 ? '1 file' : `${files} files`} restored to ${place}${kept === 0 ? '.' : `, ${kept} kept.`}`,
    doneWarning: (n: number) =>
      n === 1
        ? 'Done with a warning: 1 file couldn’t be written. The log names it.'
        : `Done with a warning: ${n} files couldn’t be written. The log names them.`,
    /** restore_incomplete: the numbers of that step; never “checked”, restic did not check such a restore. */
    doneIncomplete: (files: number, place: string, kept: number, failed: number) =>
      `Done with a warning: ${files === 1 ? '1 file' : `${files} files`} restored to ${place}${kept === 0 ? '' : `, ${kept} kept`}. ${
        failed === 1 ? '1 file couldn’t be written' : `${failed} files couldn’t be written`
      }. The log names them.`,
    cancelledOriginal:
      'Cancelled. What was already restored is there. The file the app was writing may be incomplete: restore it again and choose “Replace”.',
    cancelledFolder:
      'Cancelled. What was already restored is there. The file the app was writing may be incomplete: restore it again.',
    failed: 'Restoring didn’t work. The log says why.',
    /** The result on the page from the steps of the run (Teil 1, “While it runs and afterward”). */
    previewChanged: 'Something there has changed since the preview. The app has replaced nothing. Open “To the original place” again.',
    /** As the dialog's `original.skipped` (I3). */
    pathSkipped: (path: string) =>
      `The app skips ${path}: there, on the way there or inside it is a link, or something there is of a different kind than in the version. Select single files from it or restore it to another folder.`,
    /** restore_path_skipped with `count`: the paths left out beyond those named one by one. */
    pathsSkippedMore: (n: number) =>
      n === 1
        ? 'The app skips 1 more item: there, on the way there or inside it is a link, or something there is of a different kind than in the version. Select single files from it or restore it to another folder.'
        : `The app skips ${n} more items: for each of them there, on the way there or inside it is a link, or something there is of a different kind than in the version. Select single files from them or restore them to another folder.`,
    /** restore_path_skipped with why 'case' (only the program, on Windows and macOS). */
    pathSkippedCase: (path: string) =>
      `${path} wasn’t restored: in the same folder there is a name that differs from it only in upper and lower case, and this computer treats both as the same. Select this item on its own and restore it to another folder.`,
    /** restore_path_skipped with why 'name' (only the program, on Windows). */
    pathSkippedNameFile: (path: string) =>
      `${path} wasn’t restored: this path contains a name that Windows can’t create, or can’t create unambiguously. Download the file on its own; the browser gives it an allowed name.`,
    pathSkippedNameFolder: (path: string) =>
      `${path} wasn’t restored: this path contains a name that Windows can’t create, or can’t create unambiguously. Download the folder and unpack it in Explorer: in the ZIP, every such name is replaced by one that Windows accepts, and the file “Geänderte Namen.txt” inside lists the changes.`,
    /** restore_path_skipped with why 'too_many'. */
    pathSkippedTooMany: (path: string, first: string) =>
      `${path} wasn’t restored because it contains ${first}: this computer can’t create that name, or can’t create it unambiguously, and restoring everything else in it one by one would be too many items. Choose smaller folders or single files from it.`,
    everythingSkippedTooMany: (first: string) =>
      `Nothing was restored because it contains ${first}: this computer can’t create that name, or can’t create it unambiguously, and restoring everything else one by one would be too many items. Choose subfolders or single files.`,
    /**
     * restore_path_skipped with why 'too_large' (only the program, on Windows and macOS: NARROW_ENTRIES_MAX, counted over
     * all chosen folders of one restore together, so a folder may fall out that alone would fit).
     */
    pathSkippedTooLarge: (path: string) =>
      `${path} wasn’t restored: that is more items than the restore program on this PC can check before restoring. Restore less at once, or choose subfolders from it.`,
    everythingSkippedTooLarge:
      'Nothing was restored: the folder has more items than the restore program on this PC can check before restoring. Choose subfolders and restore them one by one.',
    /** restore_path_skipped with `count` and why 'case', 'name', 'too_many' or 'too_large'. */
    pathsSkippedReasonMore: (n: number) =>
      n === 1 ? '1 more item wasn’t restored for one of these reasons.' : `${n} more items weren’t restored for one of these reasons.`,
    /** Two folders of the list with the same name (the program and the app). */
    folderOption: (name: string, path: string) => `${name} · ${path}`,
    verifyFailed: 'The check after restoring found differences. Restore it again.',
    folderExists: 'The app found no free name for the new folder. Choose another folder.',
    log: 'Log',
    /** VMs (Etappe 5, Design 9): the page “Restore” for a VM. */
    vm: {
      label: (name: string) => `${name} (VM)`,
      /** The lines of the top level of a state beside the disk files. */
      roots: { description: 'Description', nvram: 'Startup settings (NVRAM)', tpm: 'TPM state' },
      secretsNote: 'The description can contain the VNC password of your VM, and the NVRAM and TPM state can contain keys. Keep them safe.',
      /** At a disk file: it can only be fetched into another folder. */
      diskOnlyOther: 'The app restores a disk file only to another folder, without empty parts.',
      wholeButton: 'Restore whole VM …',
    },
    /** VMs (Etappe 5, Design 9): the dialog “Restore whole VM”. */
    vmWhole: {
      checking: 'The app is checking the version …',
      /** The title of the dialog. */
      title: (name: string) => `Restore ${name} completely`,
      /** While the order is sent: the server checks everything again before it queues the run. */
      sending: 'The app checks everything once more and then starts. This can take a few minutes. While it is checking, “Cancel” still stops it.',
      /** A disk file in the list of files of the lead; `allocated` is how much of it is occupied. */
      file: (file: string, size: string, allocated: string) => `${file} (${size}, ${allocated} of it used)`,
      /** As `file` when the occupied size is not known. */
      fileNoAllocation: (file: string, size: string) => `${file} (${size})`,
      /** The VM runs; `files`: the files, joined as a list; `stateTime` as the page words it (formatStateTime). */
      lead: (name: string, minutes: number, stateTime: string, files: string) =>
        `The app shuts down ${name} (for at most ${minutesOf(minutes)}, after that it forces it off) and restores the version from ${stateTime}: ${files}.`,
      /** The VM is off. */
      leadOff: (name: string, stateTime: string, files: string) => `The app restores the version of ${name} from ${stateTime}: ${files}.`,
      /** The VM is gone from Unraid. */
      leadGone: (name: string, stateTime: string, files: string) =>
        `${name} no longer exists in Unraid. The app creates it again from the version from ${stateTime}: ${files}.`,
      /** The names of the small files in the list of files. */
      smallFiles: { nvram: 'Startup settings', tpm: 'TPM state' },
      /** In bold. */
      replaced: (name: string) => `The current disks of ${name} are replaced. No copy of them is kept.`,
      beside: (name: string) =>
        `The app writes the disks next to the old ones first and replaces them only when everything is there; if something fails before that, ${name} stays as it was.`,
      deleteFirst: (name: string) =>
        `There isn’t enough space to write the disks next to the old ones first. The app can delete the current disks first. Then there is a time when ${name} has no complete disk: if restoring fails in that time, ${name} stays off until you try again.`,
      deleteFirstTick: (name: string) => `I know that ${name} is left without disks if restoring fails.`,
      tick: (name: string) => `I know that the current disks of ${name} are replaced.`,
      confirmName: (name: string) => `To confirm, enter the name of the VM: ${name}`,
      startAfter: (name: string) => `Start ${name} afterward`,
      managedSave: (name: string) => `${name} has saved memory; it is discarded.`,
      descriptionRestored:
        'The settings of the VM come from the version; whatever you have changed on it in Unraid since then is gone afterward.',
      missingIso: (file: string) => `${file} is missing; remove it from the VM in Unraid, otherwise the VM doesn’t start.`,
      spaceUnknown: 'The app doesn’t know how much space is free there.',
      notPromised:
        'The app can’t promise that a VM it creates again starts after an Unraid update (Unraid’s VM editor fixes that with “Update”). It also can’t promise anything for passed-through devices and drives, Unraid’s list of snapshots and ISO files.',
      button: 'Restore',
      started: 'Running. You can follow the progress at the top and in the log.',
      /** Why the check refuses (VmWholeRefusal.reason); no button then. */
      refused: {
        no_manifest: 'This version has no information for restoring.',
        libvirt: 'The app can’t reach VM management right now. “VMs” shows what is missing.',
        /** `name`: the name of the other VM that has it today. */
        name_taken: (name: string) => `There is already another VM named ${name}. Rename it in Unraid.`,
        has_snapshots: (name: string) =>
          `${name} has snapshots in Unraid today. Remove them in Unraid first; otherwise Unraid’s snapshots would no longer match the disks.`,
        used_by_other: (path: string, other: string) => `${path} is used today by the VM ${other}. The app doesn’t replace a file of another VM.`,
        place_ambiguous: (path: string) =>
          `${path} is on two drives today. The app doesn’t know which file is the right one, and doesn’t restore.`,
        /** Also a file on no drive the app knows (no_drive) and a place outside the fence of the libvirt places (A10, A11). */
        place: (path: string) =>
          `${path}: The app doesn’t restore to this place. Today it is a link, is behind one, is on no drive the app knows, or is outside the places that it describes through Unraid’s VM management.`,
        no_space: (needed: string, free: string) => `There isn’t enough space: ${needed} needed, ${free} free. The app doesn’t restore.`,
        paused: (name: string) => `${name} is paused or asleep. Resume it in Unraid or shut it down, then it works.`,
        busy: 'A restore is already waiting or running for this VM.',
        crashed: (name: string) => `${name} has crashed. Shut it down in Unraid and then check again.`,
      },
    },
  },
  /** Docker-Container (Etappe 4); the sentences of Design 8, word for word, the others from P14. */
  docker: {
    /** The box at the top of the area Docker, for each state of the access but `ok`. */
    access: {
      no_socket:
        'The app can’t reach Docker: its container is missing the mount “Docker” (/var/run/docker.sock). To add it: in Unraid go to “Docker”, click the icon of this app, then “Edit”. At the very bottom click the link “Add another Path, Port, Variable, Label or Device”, choose the type “Path”, name it “Docker”, enter /var/run/docker.sock for both paths, then click “Add” and “Apply”. The app keeps backing up your folders as before.',
      no_access:
        'Docker doesn’t allow the app. The app has to run as root: if its template has another user (--user) under “Extra Parameters”, take it out.',
      unreachable: 'Docker isn’t answering right now. The app tries again soon. Until then no containers are backed up.',
      too_old: (version: string) =>
        `Docker on your server is too old for the app (interface ${version}, at least 1.41 is needed). Update Unraid.`,
      api_unsupported: 'Docker on your server is newer than this version of the app knows. Update the app.',
      own_unknown:
        'The app can’t find its own container among your containers. So that it never stops itself, it backs up no containers until then. The log of the container has more.',
    },
    templatesMissing:
      'The app can’t see the Unraid templates: its container is missing the mount “Unraid templates” (/boot/config/plugins/dockerMan/templates-user). It backs up containers anyway, but without their template; a deleted container then can’t be set up again with two clicks. Add it as above: type “Path”, name “Unraid templates”, both paths /boot/config/plugins/dockerMan/templates-user, access “Read/Write”.',
    /** The grey hints under the box of the status. */
    hints: {
      intro:
        'The app can now back up Docker containers too. Under “Docker” you find all containers of your server, turned off. Turn on what should be backed up.',
      newNames: (names: string[]) => `New in Docker: ${names.join(', ')}. Under “Docker”, turn on what should be backed up.`,
      /** 4c. */
      suggestions: (n: number) =>
        n === 1 ? '1 suggestion for a dependency under Docker.' : `${n} suggestions for dependencies under Docker.`,
      hide: 'Hide',
      look: 'View',
    },
    uploadStop: {
      row: (name: string, target: string) =>
        `${name} is stopped during every backup until the upload to ${target} is done. Also tick a destination at home (server disk, NAS or USB): then ${name} is only stopped until it is backed up there, and the upload runs afterwards while it is running again.`,
      choose: 'Choose destinations',
      noHouseBefore: 'You add a destination at home under ',
      noHouseLink: 'Settings › Destinations',
      noHouseAfter: '.',
      area: (n: number) =>
        n === 1
          ? '1 container is stopped during every backup until its upload is done.'
          : `${n} containers are stopped during every backup until their upload is done.`,
      areaTail: (n: number) =>
        n === 1
          ? 'With a destination at home as the first destination it is only stopped briefly.'
          : 'With a destination at home as the first destination they are only stopped briefly.',
      changeMany: 'Change destinations for several',
    },
    /** The row of a container. */
    row: {
      own: 'this app',
      ownText: 'Is never stopped. The app puts its own settings into the destinations itself after every backup.',
      isNew: 'new',
      notBackedUp: 'not backed up',
      waitingFirst: 'waiting for the first backup',
      off: 'is off; backed up without stopping and stays off',
      paused: 'is paused; the app backs it up only when it runs again or is off',
      startFailed: 'couldn’t be started after the backup',
      noPathTicked: 'No path selected: only the template and description are backed up, without stopping.',
      noPathOk: 'That’s fine',
      noPathTickedOk: 'No path selected, confirmed by you: only the template and description are backed up, without stopping.',
      noPathWarnAgain: 'Warn me again',
      gone:
        'This container no longer exists in Docker. Its backups stay. If it has a new name, turn it on under the new name and remove this item.',
      goneHeading: 'No longer present',
      /** The title of the size before the first backup: why it is not known. */
      noSizeTitle: 'The app knows the size after the first backup.',
      /** Behind the name: whether the container is running, as Docker tells it. */
      run: { running: 'running', stopped: 'stopped', paused: 'paused', restarting: 'restarting' },
      nameWithKind: (name: string) => `${name} (container)`,
      empty: 'Docker reports no containers.',
    },
    /** The opened row: what is backed up. */
    paths: {
      heading: 'What is backed up',
      /** Why a path is not backed up; `readable` has none. */
      status: pathStatusTexts,
      targetInside: 'A destination inside it is left out.',
      stopWait: 'Wait time when stopping',
      stopWaitHelp:
        'This is how long Docker waits for the container to end by itself; after that Docker ends it by force, like “Stop” in Unraid.',
      stopWaitError: 'Please enter a whole number from 5 to 600.',
    },
    /** The question before a target over the internet is ticked for a container without a state there (ED7, P23). */
    firstUpload: {
      text: (name: string, target: string, duration: string, size: string, limit: string) =>
        `The first backup of ${name} to ${target} stops ${name} for ${duration} (${size} at no more than ${limit}). After that it usually takes only minutes. Better: back up ${name} to a destination at home first.`,
      /** The target has no upload limit: the estimate is made with 10 Mbit/s. */
      textNoLimit: (name: string, target: string, duration: string, size: string) =>
        `The first backup of ${name} to ${target} stops ${name} for ${duration} (${size}; the app doesn’t know how fast your connection is, it assumes 10 Mbit/s). After that it usually takes only minutes. Better: back up ${name} to a destination at home first.`,
      textNoSize: (name: string, target: string) =>
        `The first backup of ${name} to ${target} stops ${name}, and the app doesn’t know yet for how long. After that it usually takes only minutes. A destination at home is not required, but better: then ${name} is only stopped until it is backed up there, and the upload runs afterwards while it is running again.`,
      confirm: 'Select anyway',
      /** The same question after the switch “turn on”: nothing is ticked there. */
      confirmSwitch: 'Turn on anyway',
      cancel: 'Cancel',
    },
    /** In “Where and how long” of a container with two targets due at the same time (ED32). */
    /** 4c: what a container needs. */
    needs: {
      heading: 'Needs',
      none: 'Nothing',
      help:
        'If a container needs another one, the app stops both together during the backup: first the one that needs, then the other. They are started in the reverse order.',
      title: (name: string) => `What does ${name} need?`,
      /** The sentence of the error needs_circle, with the chain the server names. */
      circle: (chain: string[]) => `That would make a loop: ${chain.join(' → ')}.`,
      change: 'change',
      save: 'Save',
      cancel: 'Cancel',
      /** After the name of a needed container that is switched off. */
      offNote: '(off, not backed up)',
      pick: 'Which containers does it need?',
      nobody: 'There is no other container.',
    },
    /** 4c: the dialog of the suggestions. */
    suggestions: {
      title: 'Suggestions for dependencies',
      /** “Nextcloud probably needs MariaDB: a setting names MariaDB (variable MYSQL_HOST).” */
      line: (view: SuggestionView) => `${view.name} probably needs ${view.needs}: ${suggestionReason(view)}.`,
      reason: suggestionReason,
      accept: 'Take over',
      refuse: 'Not correct',
      none: 'There are no open suggestions.',
      /** docker_unreachable in this dialog (M3): the list of all containers could not be read, or not in time. */
      unreachable: 'The app can’t read the containers right now. Try again in a moment.',
      /** After the sentence of needs_circle under a line (I5): the way on. */
      circleHint: 'Choose “Not correct”.',
    },
    /** 4d: “Restore whole container”. */
    whole: {
      button: 'Restore whole container …',
      title: (name: string) => `Restore ${name} completely`,
      /**
       * What the app does with a running container; `when` from formatStateTime(…, 'full'). `aside`: a path of the check
       * is there today (M7 of the whole-branch review); without one nothing is laid aside, and the sentence does not say so.
       */
      intro: (name: string, when: string, aside: boolean) =>
        `The app stops ${name}${aside ? ', sets these folders aside and' : ' and'} restores the version from ${when} fresh:`,
      /** The container is there but not running; `when` and `aside` as in `intro`. */
      introOff: (name: string, when: string, aside: boolean) =>
        `${name} is off. The app ${aside ? 'sets these folders aside and ' : ''}restores the version from ${when} fresh:`,
      /** The container is gone from Docker (`goneBefore` says so); `when` and `aside` as in `intro`. */
      introGone: (when: string, aside: boolean) =>
        `The app ${aside ? 'sets these folders aside and ' : ''}restores the version from ${when} fresh:`,
      /** One line per path of the state: `size` null when not known. */
      pathLine: (path: string, size: string, aside: string) => `${path} (${size}) becomes ${aside}.`,
      /** A path that does not exist now is simply written back. */
      pathLineNew: (path: string, size: string) => `${path} (${size}) is created new.`,
      nothingDeleted: 'Nothing is deleted.',
      startsAgain: (name: string) => `After that the app starts ${name} again.`,
      /** In place of `startsAgain` for a container that is not running. */
      staysOff: (name: string) => `${name} stays off afterward.`,
      /**
       * In place of `startsAgain` for a container gone from Docker. Neutral: it does not promise the template (the run
       * tells afterwards whether it came back, with the step's sentence).
       */
      goneBefore: (name: string) =>
        `${name} no longer exists in Docker. After restoring, you set it up again in Unraid: “Docker”, “Add Container”, choose my-${name} under “Template”, “Apply”. Unraid downloads the image again. If the template isn’t there, set it up again under “Apps”, “Previous Apps”.`,
      image: (name: string, image: string) =>
        `At backup time ${name} had the image ${image}; the app can’t promise that a newer version copes with the old data.`,
      groupStops: (name: string, group: string) => `With ${name} the app also stops ${group} and starts them again afterward.`,
      /** What the app does not promise (Design 10; M5 of the whole-branch review): always under what it does. */
      notPromised:
        'Only the paths of this version come back. Named volumes, paths that aren’t selected and the data of other containers, including a database it needs, stay as they are today.',
      noSpace: (path: string) => `There isn’t enough free space at the location of ${path} (needed: the version plus 10%).`,
      spaceUnknown: (path: string) => `It can’t be determined how much space is free at the location of ${path}.`,
      templateMissing: (name: string) =>
        `The Unraid template of ${name} is missing today; the app creates it again from the version.`,
      typeName: (name: string) => `To confirm, enter the name of the container: ${name}`,
      nameLabel: 'Name of the container',
      submit: 'Restore whole container',
      noCopy: 'Restore without a safety copy',
      noCopyConfirm: (name: string) => `I know that the current data of ${name} is deleted in the process.`,
      /** The container is gone from Docker: after the data and the template are back. */
      goneAfter: wholeGoneAfter,
      /** In the row of the container under Docker, after it. */
      setAside: (date: string, path: string, size: string) => `Set aside when restoring on ${date}: ${path}, ${size}`,
      deleteAside: 'Delete',
      deleteAsideConfirm: (name: string) => `To confirm, enter the name of the container: ${name}`,
      /** M2: in the dialog of the deletion, above the field. */
      deleteFinal: 'The folder is deleted for good. This can’t be undone.',
      /** M2: the deletion refused (code restore_place_not_allowed from the route of the deletion). */
      deleteRefused: 'The app doesn’t delete this folder: it is a link or is behind one, or it contains a destination or the data folder of the app.',
      checking: 'The app is checking the version …',
      /** While the order is sent: the server checks everything again before it queues the run (I2). */
      sending: 'The app checks everything once more and then starts. This can take a few minutes. While it is checking, “Cancel” still stops it.',
      sizeUnknown: 'Size unknown',
      /** Why the check refuses (WholeRefusal.reason); no submit then. */
      refused: {
        /** Causes: a link or behind one, a whole share or disk, holds a target or the app's data folder, or another container uses it too. */
        place: (path: string) => `${path}: The app doesn’t restore a whole container there. The place is a link or is behind one, is a whole share or disk, contains a destination or the data folder of the app, or another container uses it too.`,
        /** `by`: the paused one; the container itself, or another member of its group (I6 of the whole-branch review). */
        paused: (name: string, by: string) =>
          `${by === name ? name : `${by} from the group of ${name}`} is paused. Resume it in Unraid or stop it, then it works.`,
        /** No catalog, Docker not answering, no access, too old, or this app not found among the containers. */
        docker: 'The app can’t use Docker right now. “Docker” on the Overview says why.',
        no_paths: 'There is no path in this version, only the description and template.',
      },
      /** A path has too little space: the ordinary button is off. */
      shortBlocks: 'It doesn’t work with a safety copy: there isn’t enough space.',
      /** In the row of a set-aside folder whose deletion runs. */
      asideDeleting: 'is being deleted …',
      /** The heading under the table for set-aside folders of removed containers. */
      orphanHeading: 'Set aside by removed containers',
      deleteOrphanConfirm: (name: string) => `To confirm, enter the name of the folder: ${name}`,
      started: 'Running. You can follow the progress at the top and in the log.',
    },
    /** The page “Restore” for a container. */
    restore: {
      meta: 'Description and template',
      metaWarning: 'The description contains the settings of the container, including passwords. Keep it safe.',
      stop: (name: string) => `Stop ${name} briefly for this (recommended)`,
      stopExplain: (name: string) => `The app stops ${name}, restores the files and starts it again.`,
      /** 4c: with its group. */
      stopExplainGroup: (name: string, group: string) =>
        `The app stops ${name} and ${group}, restores the files and starts them again.`,
      changeRoot: (path: string) => `Your selection in ${path} will be dropped. Continue?`,
    },
  },
  deleteStates: {
    title: (item: string, target: string) => `Delete versions: “${item}” in ${target}`,
    pick: 'Select which versions should go.',
    newest: 'the newest',
    leavesSoon: 'drops out soon anyway',
    added: (size: string) => `${size} new`,
    /** Between the size, what came new and the marks of a state, behind its time. */
    factsSeparator: ' · ',
    count: (picked: number, all: number, left: number, target: string) =>
      `${picked} of ${all} selected. After that, ${left === 1 ? '1 version is left' : `${left} versions are left`} in ${target}.`,
    next: 'Continue',
    back: 'Back',
    submit: 'Delete permanently',
    confirmTitle: 'Really delete?',
    gone: (n: number, item: string, target: string) =>
      n === 1
        ? `This version of “${item}” in ${target} is gone for good afterward:`
        : `These ${n} versions of “${item}” in ${target} are gone for good afterward:`,
    untouched: (target: string, left: number) =>
      `Other destinations and other folders aren’t touched. In ${target}, ${left === 1 ? '1 version is left' : `${left} versions are left`}. The app frees the space at the next clean-up in ${target}.`,
    all: (item: string, target: string) => `This deletes all versions of “${item}” in ${target}.`,
    othersLeft: (target: string, n: number) => (n === 1 ? `In ${target}, 1 version is left.` : `In ${target}, ${n} versions are left.`),
    othersSome: (target: string) => `In ${target}, some versions are left.`,
    noneLeft: (item: string) => `After that there isn’t a single backup of “${item}” left.`,
    uploadYields: 'The first upload briefly makes room for it.',
    typeName: 'To confirm, type the name:',
    password: 'Your password for the app:',
    wrongPassword: 'The password isn’t correct.',
    /** 400 invalid_input with field 'name' after the password: the name of a removed folder no longer fits the target. */
    nameChanged: 'The name doesn’t match the versions in the destination. Close the window and reload the list.',
    tooMany: (seconds: number) =>
      `Too many attempts. Wait ${seconds < 60 ? (seconds === 1 ? '1 second' : `${seconds} seconds`) : Math.ceil(seconds / 60) === 1 ? '1 minute' : `${Math.ceil(seconds / 60)} minutes`}.`,
    /** Not errorCodeTexts.target_unreachable and target_timed_out: those speak of removing a folder. */
    unreachable: (target: string) => `The destination “${target}” isn’t reachable. Nothing was deleted.`,
    timedOut: (target: string) =>
      `The destination “${target}” didn’t answer in time. Nothing was deleted. Try again.`,
    /** Below the counter when more states are ticked than one deletion takes. */
    tooManyPicked: (max: number) => `You can delete at most ${max} versions at once.`,
    /** While Next waits for the server's check. */
    checking: 'The app is checking the versions in the destination …',
    /** Closing the dialog does not stop the deletion at the server. */
    busyDeleting: 'Deleting … Closing doesn’t stop the deletion.',
    /** A deletion was sent and no answer came back, or one the app does not know. */
    answerLost: 'The answer to the deletion didn’t arrive. The list shows whether versions were deleted; it is being reloaded.',
    deleted: (n: number, target: string, by: 'next_run' | 'own_scheduled_run') =>
      `${n === 1 ? '1 version' : `${n} versions`} deleted. The app frees the space at the next clean-up in ${target} (${by === 'own_scheduled_run' ? 'in the next scheduled backup of this destination' : 'after the next backup to it'}, if the clean-up is due), or right away with “Clean up now” under “Settings”.`,
  },
};
