import type { Texts } from '../strings.de.ts';
import { EMERGENCY_STEPS, s3Texts, vmDiskStatusTexts } from './base.ts';

export const programPart: Pick<Texts, 'program' | 'help' | 'vms'> = {
  vms: {
    /** The box at the top of the area VMs, for each state of the access but `ok`. */
    access: {
      no_socket:
        'The app can’t reach Unraid’s VM management. Is the VM service running (“Settings” › “VM Manager”)? If it is, the container of the app is missing the mount “VM management” (/var/run/libvirt). To add it: in Unraid go to “Docker”, click the icon of this app, then “Edit”. At the very bottom click the link “Add another Path, Port, Variable, Label or Device”, choose the type “Path”, name it “VM management”, enter /var/run/libvirt for both paths, then click “Add” and “Apply”. The app keeps backing up your folders and containers as before.',
      no_access:
        'VM management doesn’t let the app in. The app has to run as root: if its template has another user (--user) under “Extra Parameters”, remove it.',
      unreachable:
        'VM management isn’t answering right now. If the VM service is off, that is expected. If you just restarted it, restart the app too (Unraid: “Docker”, this app, “Restart”). Until then no VMs are backed up.',
      no_client: 'This app is missing a part for VMs. Update the app.',
    },
    /** The yellow box at the top of the area, beside every state of the access: the container still has the old mount. */
    legacyMount:
      'The container of the app still has the mount “VM settings” (/etc/libvirt). The app no longer needs it, and it can stop the VM service of Unraid from starting again after you turned it off. To remove it: in Unraid go to “Docker”, click the icon of this app, then “Edit”, click “Remove” next to “VM settings”, then “Apply”. Until then your backups keep running as before.',
    /** Under the box of the status, until the owner hides it. */
    intro:
      'The app can now back up VMs too. Under “VMs” you see all the VMs of your server, turned off. Turn on what should be backed up; the app then asks once more, because it shuts the VM down for every backup.',
    newNames: (names: string[]) => `New under VMs: ${names.join(', ')}.`,
    hide: 'Hide',
    /** The head of the area, as „1 von 2 gesichert“. */
    head: (saved: number, total: number) => `${saved} of ${total} backed up`,
    goneHeading: 'No longer present',
    backUpNow: 'Back up now',
    remove: 'Remove …',
    row: {
      isNew: 'new',
      /** Behind the name: whether the VM is running, as Unraid tells it. */
      run: { running: 'running', off: 'stopped', paused: 'paused', suspended: 'asleep', shutting_down: 'shutting down', crashed: 'crashed' },
      off: 'is off; it is backed up without shutting down and stays off',
      paused: 'is paused; the app backs it up only when it is running or off again',
      suspended: 'is asleep; the app backs it up only when it is running or off again',
      managedSave: 'has a saved memory state; start it once and shut it down, then the app backs it up',
      temporary: 'was created temporarily; the app backs up only VMs that Unraid knows permanently',
      startFailed: 'couldn’t be started after the backup',
      restoreIncomplete: 'restore was interrupted; the app doesn’t back it up until you restore it completely',
      snapshots:
        'has snapshots; the whole chain is backed up, but every backup is yellow (whether Unraid knows the snapshots again after the restore hasn’t been checked)',
      noDisk: 'No disk file the app can back up; only the settings, NVRAM and TPM state are backed up.',
      gone: 'This VM no longer exists in Unraid. Its backups stay; under “Restore” you can restore it completely.',
    },
    /** „Ist erledigt …“ of a VM whose restore was interrupted. */
    restoreDone: {
      button: 'Mark as done …',
      title: 'Mark the restore as done',
      text: (name: string) => `The app backs up ${name} again as soon as you confirm. Do this only if ${name} runs properly in Unraid again.`,
      confirm: (name: string) => `To confirm, enter the name of the VM: ${name}`,
      ok: 'Done',
      nameLabel: 'Name of the VM',
    },
    disks: {
      /** A disk file with its sizes; `allocated` is how much of it is occupied. */
      line: (file: string, virtual: string, allocated: string, path: string) => `${file} · ${virtual}, of which ${allocated} used · ${path}`,
      /** As `line` when the occupied size is not known. */
      lineNoAllocation: (file: string, virtual: string, path: string) => `${file} · ${virtual} · ${path}`,
      /** Why a disk file is not backed up and the VM with it (red): Design 2, the table „Platten nach Art“. */
      status: vmDiskStatusTexts,
      /** What the app does not back up, with its reason (Design 2): ISO files, passed-through drives, files elsewhere. */
      notSaved: {
        iso: 'ISO file, not backed up',
        passthrough: 'passed-through drive, not backed up',
        elsewhere: 'isn’t in a file on the server, not backed up',
      },
      hostdev: (label: string) => `passed-through device (${label})`,
      hostdevNote:
        'If data of your VM is on a passed-through drive or device, the app doesn’t back it up; back it up inside the VM itself or as a folder.',
      /** Under a disk whose file builds on another (a snapshot). */
      chain: (file: string) => `builds on ${file} (snapshot)`,
      nvram: 'Startup settings (NVRAM): read during the backup',
      tpm: 'TPM state: read during the backup',
      waitLabel: 'Wait time when shutting down',
      /** Behind the field of the waiting time: the field takes minutes (the server keeps seconds). */
      waitUnit: 'minutes',
      waitHelp: 'How long the app waits for the VM to turn itself off.',
      waitError: 'Please enter a whole number from 1 to 60.',
      forceLabel: 'Force off if necessary',
      forceHelp:
        'If the VM is still on after the wait time, the app turns it off like pulling the plug. Whatever the VM is writing at that moment can be damaged. If this switch is off, the app doesn’t back up the VM in that case and reports it.',
    },
    size: {
      /** Where the occupied size is not known: the title of the dash. */
      unknownTitle: 'The app doesn’t know how much is used; it counts with the file size.',
      /** The title of the occupied size: the size of the disk as the VM sees it. */
      ofTitle: (virtual: string) => `of ${virtual}`,
    },
    /** The line under the waiting time: how long a backup holds the VM; `last` null or missing: no backup yet. */
    estimate: (name: string, duration: string, last?: string | null) =>
      last === undefined || last === null
        ? `A backup holds ${name} for ${duration}.`
        : `A backup holds ${name} for ${duration} (last time ${last}).`,
    /** The question when switching a VM on, and when a new target is ticked (VD17). */
    confirm: {
      /** The title of the dialog, for switching on and for a new target alike. */
      title: (name: string) => `Back up ${name}`,
      intro: (name: string) => `The app shuts ${name} down for every backup and starts it again afterwards.`,
      /** One line per target: how long its first backup holds the VM (estimated). */
      first: (name: string, target: string, duration: string) =>
        `The first backup to ${target} holds ${name} for ${duration} (estimated; the app knows exactly after the first time).`,
      lead: (name: string, target: string, duration: string) =>
        `The app shuts ${name} down for every backup and starts it again afterwards. The first backup to ${target} holds ${name} for ${duration} (estimated; the app knows exactly after the first time).`,
      /** A target over the internet with an upload limit. `duration` brings its own “about” (formatDurationEstimate). */
      remote: (target: string, size: string, limit: string, duration: string, name: string) =>
        `Uploading to ${target} adds to this: ${size} at no more than ${limit}, ${duration} altogether. Better: back up ${name} to a destination at home first.`,
      /** A target over the internet without a limit: the estimate takes 10 Mbit/s. */
      remoteNoLimit: (target: string, size: string, duration: string, name: string) =>
        `Uploading to ${target} adds to this: ${size}, estimated at 10 Mbit/s, ${duration} altogether. Better: back up ${name} to a destination at home first.`,
      switchOn: 'Turn on',
      tickAnyway: 'Select anyway',
      cancel: 'Cancel',
    },
  },
  help: {
    title: 'Help',
    downloads: {
      title: 'Download the restore program for the PC',
      text: (version: string): string =>
        `Version ${version}, as a ZIP from the app’s project page, about 90 MB each. Unpack the ZIP and read the guide in it.`,
      systems: { windows: 'Windows', 'mac-apple': 'Mac with Apple chip', 'mac-intel': 'Mac with Intel chip', linux: 'Linux' },
      all: 'All versions:',
    },
    // The long form of Lime Technology's naming policy for third-party apps, word for word (Etappe 14, R23).
    trademark:
      'Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or sponsored by Lime Technology, Inc.',
    sections: {
      emergencyServer: {
        title: 'In an emergency: a new server',
        paragraphs: [
          'Your server is broken. You have a new one (or the old one with new disks) and have set up Unraid again. This is how everything comes back:',
          ...EMERGENCY_STEPS.map((step, index) => `${index + 1}. ${step}`),
          'If your destination is Google Drive, the app first asks for your Google access, as when you created it.',
          'If your destination holds no saved settings yet, because its backups come from an older version of the app, choose “Continue without settings”: the app takes over only this destination, and you find your items under “Restore” among the removed items. You then set up folders, selections and schedules again.',
          'You can bring several containers back in one go: under “Restore”, on the “Docker” tab, select them and choose “Restore selected …”. “Docker with appdata” brings back the data and the Unraid templates, “Docker only” just the templates. You then add the containers themselves in Unraid: “Apps”, “Previous Apps”; you can select several there and install them in one go.',
          'The new server doesn’t bring the history (the log) with it. It starts empty, with the entry “Take over”.',
        ],
      },
      emergencyPc: {
        title: 'In an emergency without a server: the program for the PC',
        paragraphs: [
          'If the app itself no longer works, or you just want a file quickly: the “Wiederherstellen” program for the PC and the guide in its ZIP still work, as before. It restores files and folders to a PC with Windows, Mac or Linux, without the app and without the server.',
          'You get the program as a ZIP for Windows, Mac or Linux: from the downloads at the end of this section, or on the app’s project page on GitHub under “Releases”. Download it while everything works, not only in an emergency.',
          'You need the program with its guide, your backup password or the printed emergency key, and ideally the emergency file. The emergency file tells the program where your destinations are; you download it under “Settings” with “Show emergency key”. Keep everything together, for example on a USB stick, and as safe as the emergency key.',
          'How to start the program and open a destination is in the guide in the ZIP. Use it on your own PC: as long as it runs, another program on this PC can read your backups.',
        ],
      },
      damaged: {
        title: 'When the check finds damage',
        paragraphs: [
          'Once a month the app checks every destination: it reads the whole structure and a sample of the stored data, really from the destination. A destination over the internet that is backed up only manually is checked only when you choose “Check now” there. If a part looks damaged, it reads it a second time. If it is still damaged, it shows in the red box of the destination under “Settings” › “Destinations” and, if a turned-on item backs up to it, in the Overview too.',
          'First check that all disks of your server are mounted (for a USB drive or a NAS: that it is running). If one is missing, a healthy backup looks damaged. Then choose “Check now”.',
          'Which files are affected can’t be said for sure. Some versions may no longer be completely restorable. Your other destinations aren’t affected.',
          'The app can’t repair a destination. It keeps backing up to it, but new backups can inherit the damage. It no longer cleans up there, so that nothing disappears for good.',
          'To start over: under “Add destination” create a new destination in an empty folder and select it for all items. Keep the damaged destination until the new one has as many versions as you need; then remove it. If you need something from an older version before then, restore it from another destination first.',
          'For experts: restic itself has a command called repair. How to open a destination with restic without the app is in the guide of the app (README) under “Reading backups without the app”. Do this only if you know what you are doing.',
        ],
      },
      cleanUp: {
        title: 'Cleaning up',
        paragraphs: [
          'Removed and deleted versions take up space at the destination until the app cleans up. It does this by itself after a backup if the last clean-up of the destination was about a week ago; a destination over the internet is cleaned up only in its own scheduled backup. When it was last cleaned up is under “Settings” › “Destinations” at “Cleaned up:”. With “Clean up now” you clean up right away.',
          'It usually takes a few minutes, for a large destination an hour or longer. All backups wait for that long, and a clean-up can’t be cancelled. The Overview shows since when it has been running.',
          'If versions are missing at the destination that were still there last time, the app doesn’t clean up: if a disk is missing, a clean-up would permanently delete what those versions still need. Once the disk is back, it cleans up by itself next time.',
          'If the monthly check found damage in a destination, the app no longer cleans up there until a check says “OK” again.',
          'If a destination can’t be cleaned up several times in a row, the Overview tells you. The backups keep going anyway; the log says why it doesn’t work.',
        ],
      },
      password: {
        title: 'Forgot your password',
        paragraphs: [
          'If you forgot the password of your account, you reset the sign-in. Backup password, emergency key, destinations, folders and log are kept.',
          'In Unraid, open the container of the app under “Docker” with “Edit”. At the very bottom “Show more settings …” shows the further settings. Enter any value at RESET_LOGIN, for example 1, and apply the change.',
          'On start the app writes a code into its log. Open the app, enter the code from the last line with “Code for creating the account:” under “Create account” and create the account again.',
          'Afterwards empty the variable RESET_LOGIN again and apply the change.',
          'The backup password is something else: it is on the server so that backups run without you entering it. In an emergency the printed emergency key opens your backups instead.',
        ],
      },
      update: {
        title: 'Updating',
        paragraphs: [
          'In Unraid open “Docker” and choose “Check for Updates”. If Unraid reports an update, update the container from its menu.',
          'You update the app like any other container in Unraid, and you don’t need to sign in anywhere. If Unraid reports an error, first check that the server has an internet connection.',
          'Don’t update while a backup is running. A run that an update interrupts shows in the log as “Interrupted”; what was backed up until then stays backed up. If “Catch up on missed backups” is on, the app catches up a scheduled run after the start.',
          'Your settings are kept during an update; they are in the data folder of the app. If an update changes the structure of the database, the app first puts a copy of the old one next to it.',
        ],
      },
      internet: {
        title: 'The app on the internet',
        paragraphs: [
          'Never put the app on the internet without HTTPS. Put a reverse proxy with HTTPS in front of it.',
          'The app answers only under names it knows. The name under which you open it through the reverse proxy goes into the variable ALLOWED_HOSTS, without http:// or https:// and without a port. Separate several names with commas.',
          'If the app sits behind exactly one reverse proxy, set TRUST_PROXY to 1. Then it takes the visitor’s address from what the proxy reports. If you open the app directly through its address and port, leave TRUST_PROXY empty.',
          'Whoever can sign in controls your server: the app can stop and start containers and VMs and read and write every share. Use a long password. After several wrong passwords the app waits before the next try.',
        ],
      },
      whoReads: {
        title: 'Who can read your backups',
        paragraphs: [
          'Your backups are encrypted at the destination. Only someone who has your backup password or your emergency key can open them. Someone who only gets hold of the destination, for example a disk taken out, can’t read anything without one of the two.',
          'Every destination also holds the settings of the app, encrypted like every backup: your folders, containers and VMs, the destinations with their access, and the notifications. A new server uses them to set itself up again in an emergency. They never contain your backup password or the emergency key.',
          'Whoever has both can read these settings: access to the files of a destination and your backup password or your emergency key. If you share a destination with someone, for example a share of your NAS, the encryption protects you. If you also give them your backup password, you give them the access to all your destinations, for OneDrive your whole OneDrive. Never give out both.',
          'Backup password and emergency key are also on the server so that backups run without you entering them. They don’t protect the data on the server itself.',
        ],
      },
      takenOver: {
        title: 'Another server took over a destination',
        paragraphs: [
          'If a new server connects to a backup and then backs up to the same destination, it has taken over this destination. If the server that backed up there before notices, it no longer backs up to this destination and shows it in red. Nothing is lost: taking over deletes no version.',
          'The destination then offers two ways: “Remove destination here” or “Keep backing up here”. “Keep backing up here” asks you first. After that this server backs up there again from the next backup, and the other one stops at its next backup.',
          'If two servers back up to the same destination, they can delete each other’s versions when removing old versions. So turn the other server off, or remove the destination there. If you press “Keep backing up here” alternately on both servers, the destination goes back and forth.',
          'If an old server with an older version of the app still backs up to a destination that this server has taken over, the app shows it in yellow. Turn the old server off and then choose “The old server is off” at the destination.',
        ],
      },
    },
    /** The second sheet when the emergency key is printed (Design 7.2); the names and places of the targets come from the server. */
    emergencySheet: {
      title: 'In an emergency',
      /** The nine steps of „Der Notfall, Schritt für Schritt", without a number (the list counts them). */
      steps: EMERGENCY_STEPS,
      targetsTitle: 'Your destinations',
      /** In the place of the list when the sheet has none (the print at the set-up, and while connecting). */
      noTargets:
        'Your destinations aren’t listed here yet. Print this sheet again later under “Settings” with “Show emergency key”; then they are included.',
      noServer: 'Without a server: the “Wiederherstellen” program for the PC and its guide are on your USB stick.',
    },
  },
  program: {
    title: 'Backup Butler · Restore',
    version: (v: string) => `Version ${v}`,
    where: 'Where are your backups?',
    kindSftp: 'Hetzner Storage Box or SFTP server',
    kindFolder: 'In a folder this PC can see (USB drive, network share)',
    kindOneDrive: 'OneDrive',
    oneDrivePath: 'Folder in OneDrive',
    /** path_not_found of an opening of OneDrive: the folder, or the wrong Microsoft account; the sign-in is kept. */
    oneDrivePathNotFound: 'This folder doesn’t exist in this OneDrive. Check the folder and whether you signed in with the Microsoft account whose OneDrive holds your backups.',
    kindGoogleDrive: 'Google Drive',
    gdrivePath: 'Folder in Google Drive',
    gdriveClientId: 'Client ID',
    gdriveClientSecret: 'Client secret',
    gdriveFromFile: 'The emergency file fills in both fields if it names a destination in Google Drive with its Google access. Otherwise enter the two values you saved when you created the Google access (client ID and client secret from the Google Cloud Console).',
    gdriveSignInFirst: 'Sign in with Google first.',
    gdriveSignedIn: 'Signed in with Google.',
    gdriveStep3: 'Sign in with the Google account whose Google Drive holds your backups, and allow access. This page notices by itself when you are done.',
    gdriveClientIdError: 'The client ID looks like this: digits, a hyphen, letters and digits, then .apps.googleusercontent.com. Take it from your emergency file or from what you saved when you created the Google access.',
    gdriveClientSecretError: 'The client secret has 10 to 100 characters without spaces. Take it from your emergency file or from what you saved when you created the Google access.',
    gdrivePathNotFound: 'The program can’t see this folder in this Google Drive. Check the folder, whether you signed in with the Google account whose Google Drive holds your backups, and whether client ID and client secret are those of your Google access. If all of that is right, read in the file “Guide.txt” in the folder of the program under “From Google Drive” how to download the folder in your browser and open it with the program.',
    kindS3: 'S3 storage',
    /** Under the fields of an S3 store, when the emergency file names one. */
    s3FromFile: 'The emergency file fills in the address, the bucket and the folder. You type in the ID and the secret part of the access key; if you no longer have them, create a new one at your provider.',
    /** Under „Adresse des Speichers". */
    s3EndpointHint: 'Without https://, as your provider gives it, for example fsn1.your-objectstorage.com for Hetzner in Falkenstein.',
    signInSteps: 'Choose “Open sign-in page” and sign in with Microsoft in the new tab, with the account whose OneDrive holds your backups. If Microsoft asks whether “rclone” may access your files, agree. The tab then shows a short page of the program; close it and come back here. If the tab shows an error message instead, come back here anyway: this page tells you whether the sign-in worked.',
    signInWaiting: 'Waiting for the sign-in with Microsoft …',
    signedIn: 'Signed in with Microsoft.',
    signInFirst: 'Sign in with Microsoft first.',
    openFile: 'Open emergency file …',
    openFileHint: 'fills in everything except the passwords',
    fileBad: 'This file isn’t an emergency file of the app.',
    /** A file of the app in which no target is one the program can open (none at all, or only kinds it does not know). */
    fileNone: 'This emergency file holds no destination that the program can open.',
    /** A choice of the kind of target of which the file read names none: the file is put aside for this opening. */
    fileUnused: 'The emergency file isn’t used for this opening: it names no destination of this kind.',
    fileTarget: 'Which destination?',
    /**
     * program_other_target of an opening of a folder that carried the id of the file's folder target: likely the
     * downloaded copy of another target, which only opens without the file.
     */
    otherTargetFromFile: 'This folder holds a different destination from the one the emergency file names for a folder. If it is the copy of another destination, for example a folder downloaded from Google Drive or OneDrive, choose “Quit” above, restart the program and open the folder without the emergency file.',
    fileFolderHint: (serverPath: string) =>
      `On the server this destination was at ${serverPath}. Choose the folder where this PC sees it, for example the share on the network or the USB drive.`,
    /** In place of fileFolderHint for a NAS or PC of the file: its share, its device and the folder in the share. */
    nasFolderHint: (share: string, host: string, folder: string) =>
      `On the server this destination was in the share “${share}” on the device “${host}”, in the folder “${folder}”. Connect this share on this PC (in Explorer “Map network drive”) and then choose the folder.`,
    host: 'Address', port: 'Port', user: 'User', folder: 'Folder',
    password: 'Password of the sub-account', secret: 'Backup password or emergency key',
    folderPath: 'Folder on this PC', choose: 'Choose …', chooseTitle: 'Choose a folder on this PC',
    open: 'Open', opening: 'Opening …',
    /** A field that is empty or that the program refused, by its label; the field is marked and has the focus. */
    fieldWrong: (label: string) => `Check the field “${label}”.`,
    /** internal_error of an opening, which the program answers without a line in its text window. */
    openFailed: 'Opening didn’t work. Try again; if it fails again, restart the program with “Wiederherstellen” in its folder.',
    /** path_not_allowed in the folder choice of the PC: a folder the user may not read. */
    folderNotReadable: 'The program isn’t allowed to read this folder.',
    ownPc: 'Use the program on your own PC. As long as it runs, another program in this browser on the PC can read your backups.',
    /** As ownPc, in the program's own window (there is no browser). */
    ownPcWindow: 'Use the program on your own PC. As long as it runs, another program on this PC can read your backups.',
    firstHostKey: 'Connected without an emergency file. The server identifies itself with this key:',
    firstHostKeyAfter: 'With the emergency file the program checks it itself.',
    /** As firstHostKey and firstHostKeyAfter, when the server names more than one key. */
    firstHostKeys: 'Connected without an emergency file. The server identifies itself with these keys:',
    firstHostKeysAfter: 'With the emergency file the program checks them itself.',
    another: 'Open another destination',
    quit: 'Quit',
    quitBusy: 'You can quit when the restore is finished or cancelled.',
    /** The button to open another target is locked while a restore runs. */
    anotherBusy: 'You can open another destination when the restore is finished or cancelled.',
    quitDone: 'The program has quit. You can close this window.',
    notConnected: 'This page isn’t connected to the running program. Restart the program with “Wiederherstellen” in its folder.',
    /** In the program's own window (it has no text window), in place of notAnswering. */
    notAnsweringWindow: 'The program isn’t answering. Choose “Try again”; if that doesn’t help, close this window and restart “Wiederherstellen” in its folder.',
    /** The page's own state request got no answer (network), not a refusal of its cookie (notConnected). */
    notAnswering: 'The program isn’t answering. If its text window is still open, choose “Try again”; otherwise restart the program with “Wiederherstellen” in its folder.',
    restore: {
      unreachable: (target: string) => `${target} isn’t reachable right now. Check the connection and try again.`,
      unreachableLater: (target: string) => `${target} isn’t reachable right now. Try again later.`,
      busy: (target: string) =>
        `Another access of the program is running in ${target} right now (such as a download or a restore). Try again when it is finished.`,
      opening: (target: string) =>
        `Opening ${target} … The first time, the program loads the directory of your backups, which can take a few minutes.`,
      unpickable: 'The program can’t restore this name on its own, only together with the folder above it.',
      /**
       * The opened target holds no state of a folder, a container or a VM (the app never reaches it: it always offers its
       * removed entries). Etappe 8 (Design 5.7): the program shows containers and VMs too.
       */
      noFolders:
        'This destination holds no version of a folder, a container or a VM. The program shows what the app has backed up there; a first upload that never finished leaves no version. With “Open another destination” you open a different destination.',
      // Container und VMs im Programm (Etappe 8, Design 5.7 mit N1). `size`, `needed`, `free`: finished sizes (formatBytes).
      containerDone:
        'The files of the container are now in this folder. Nothing runs in Docker because of that. To set it up again on an Unraid server, copy the folders back there and create the container again with the template from “Description and template”.',
      vmDone:
        'The files of the VM are now in this folder. Nothing runs as a VM because of that. To set it up again on an Unraid server, copy the disk files there and create the VM again with its description. You need NVRAM and TPM state only if the VM started with UEFI or TPM.',
      diskSize: (size: string) =>
        `This disk file is ${size}, as large as the disk of the VM. The program first checks whether there is enough free space.`,
      diskNoDownload: 'A disk file can’t be downloaded, only restored into a folder.',
      /** program_space_short with neededBytes and freeBytes; without them errorCodeTexts.program_space_short. */
      spaceShort: (needed: string, free: string) =>
        `There isn’t enough space on this drive: the file needs ${needed}, ${free} is free. Choose another drive.`,
      newFolder: {
        text: (name: string) =>
          `Choose a folder on this PC, for example Downloads in your user folder. The program creates a new folder in it, named after the folder and the version, such as “${name}”, and restores everything into it. Its exact name is shown here afterwards.`,
      },
      doneWarning: (n: number) =>
        n === 1
          ? 'Finished with a warning: 1 file couldn’t be written. It is listed below.'
          // Below stand the first RESTORE_FAILED_STEPS_MAX (20, server/src/restore/caps.ts) by name, the rest as a count.
          : n > 20
            ? `Finished with a warning: ${n} files couldn’t be written; the first 20 are listed below.`
            : `Finished with a warning: ${n} files couldn’t be written. They are listed below.`,
      doneIncomplete: (files: number, place: string, kept: number, failed: number) =>
        `Finished with a warning: ${files === 1 ? '1 file' : `${files} files`} restored to ${place}${kept === 0 ? '' : `, ${kept} kept`}. ${
          failed === 1
            ? '1 file couldn’t be written; it is listed below'
            : `${failed} files couldn’t be written; ${failed > 20 ? 'the first 20 are listed below' : 'they are listed below'}`
        }.`,
      cancelledFolder:
        'Cancelled. What was already restored is there. The file the program was writing at that moment may be incomplete: restore it again.',
      failed: 'Restoring didn’t work.',
      folderExists: 'The program found no free name for the new folder. Choose another folder.',
      /**
       * restore_place_refused: right before restic the run found the folder changed since the request (gone, unreadable,
       * now a link, in a target) or could not check it; the step names no reason.
       */
      placeRefused: (place: string) =>
        `The program doesn’t restore into ${place}: the folder has changed since you chose it, or can’t be checked right now. Nothing was restored. Choose the folder again.`,
      placeTimedOut: 'The folder on this PC didn’t answer in time. Nothing was restored.',
      /** After the check of the names before restic (narrowing) failed or ran out of time: nothing was made. */
      narrowingFailed: 'Nothing was restored. Try again; for a very large folder, choose subfolders.',
      /** restore_failed with noWrite: the new folder could not be made (no right to write, read-only or full; restore-job.ts). */
      noWrite: (place: string) =>
        `The program can’t create a folder in ${place}: it isn’t allowed to write there, or the drive is read-only or full. Nothing was restored. Choose another folder.`,
      hostKeyChanged: 'The server now identifies itself with a different key than when you opened it. Nothing was restored. Check the address and open the destination again.',
      otherTarget: 'There is now a different destination there than when you opened it. Nothing was restored. Open the destination again.',
      /** The program was ended while it restored (core.stop): the run says so before the server closes. */
      interrupted: (place: string) =>
        `Interrupted because the program was quit. What was already restored is in ${place}; the file the program was writing at that moment may be incomplete. Restore it again.`,
      interruptedNothing: 'Interrupted because the program was quit. Nothing was restored.',
      /** „Abbrechen" once the new folder was made: where it lies (the dialog promised to name it). */
      cancelledIn: (place: string) =>
        `Cancelled. What was already restored is in ${place}. The file the program was writing at that moment may be incomplete: restore it again.`,
      /** After verifyFailed: where the folder lies. */
      verifyFailedIn: (place: string) => `What was restored is in ${place}.`,
      /**
       * restore_failed with reason timed_out once restic ran (the step names the folder): only the limit of restic's check
       * of the written files on this PC ends a restore so (restic/client.ts, verifyMs); not the target.
       */
      verifyTimedOut:
        'The check of the restored files on this PC didn’t finish in time. So it hasn’t been checked whether everything arrived correctly. Restore it again.',
      /** invalid_input with field paths: more than 1000, or on Windows a name with \ or more than the command line holds (F4, F2). */
      pathsTooMany:
        'That is too many or too long names for a single restore on this PC, or one of the names contains a backslash. Choose fewer items or the folder above.',
      /**
       * In the program's own window (Wiederherstellen.exe), which has no text window: the sentences of failedWhy that
       * send the owner there, in place of those (host.ts chooses when the texts are needed, with inWindow()).
       */
      failedWhyWindow: {
        locked: 'The reason isn’t known. This window doesn’t show which error it was: start “Wiederherstellen.cmd” in the same folder and restore it there again; its text window then shows it.',
        upload_limit: 'The reason isn’t known. This window doesn’t show which error it was: start “Wiederherstellen.cmd” in the same folder and restore it there again; its text window then shows it.',
        killed: 'The reason isn’t known. This window doesn’t show which error it was: start “Wiederherstellen.cmd” in the same folder and restore it there again; its text window then shows it.',
        other: 'The reason isn’t known. This window doesn’t show which error it was: start “Wiederherstellen.cmd” in the same folder and restore it there again; its text window then shows it.',
      },
      failedWhy: {
        wrong_password: 'The backup password no longer matches the destination.',
        repo_missing: 'The destination is no longer there.',
        target_full: 'There is no space left where the files are restored to, or on this PC.',
        timed_out: 'The destination didn’t answer in time.',
        stalled: 'The restore made no progress for a quarter of an hour.',
        locked: 'The reason isn’t known. The text window of the program shows which error it was.',
        upload_limit: 'The reason isn’t known. The text window of the program shows which error it was.',
        not_installed: 'The program can’t find its tool for reading the backups. Unpack the ZIP completely again.',
        killed: 'The reason isn’t known. The text window of the program shows which error it was.',
        other: 'The reason isn’t known. The text window of the program shows which error it was. Restore it again.',
      },
    },
    /**
     * In the program's own window (no text window), in place of the sentences of the same code in errors that send the
     * owner to the text window (programErrorText chooses, with inWindow()).
     */
    errorsWindow: {
      network: 'The program isn’t answering. Try again; if that doesn’t help, close this window and restart “Wiederherstellen” in its folder.',
      internal_error: 'That didn’t work. This window doesn’t show which error it was: start “Wiederherstellen.cmd” in the same folder and try again there; its text window then shows it.',
      signin_failed: 'Signing in with Microsoft didn’t work. Try again. This window doesn’t show what went wrong: start “Wiederherstellen.cmd” in the same folder and sign in there; its text window then shows it.',
      gdrive_signin_failed: 'Google answered differently than the program expected. Try again. This window doesn’t show what went wrong: start “Wiederherstellen.cmd” in the same folder and sign in there; its text window then shows it.',
    },
    errors: {
      network: 'The program isn’t answering. Is its text window still running? If not, restart it with “Wiederherstellen” in its folder.',
      internal_error: 'That didn’t work. The text window of the program shows which error it was.',
      /** The program knows no login: its cookie is missing or of an earlier start (as notConnected). */
      not_logged_in: 'This page isn’t connected to the running program. Restart the program with “Wiederherstellen” in its folder.',
      /** Opening (a folder not there or not readable, the folder at the server missing), the folder choice, the place. */
      path_not_found: 'This folder doesn’t exist, or the program can’t open it.',
      /** The place of a restore: not readable, or the folder of the opened target cannot be reached to compare (pc-place). */
      path_not_allowed:
        'The program can’t restore into this folder: it isn’t allowed to read it, or it can’t check right now whether the folder is outside the opened destination. Choose another folder or try again.',
      restore_place_not_allowed: 'The program can’t restore to this place. Restore into another folder.',
      /** The place is the opened target's folder or lies in it, or it or a folder above it carries the marker of a target. */
      folder_in_target:
        'This folder is a backup destination or is marked as one, or it is inside such a folder. The program doesn’t restore there. Choose another folder.',
      timed_out: 'The destination or the folder didn’t answer in time. Check the connection and try again.',
      target_unreachable: 'The destination isn’t reachable right now. Check the connection and try again.',
      target_timed_out: 'The destination didn’t answer in time. Check the connection and try again.',
      target_busy: 'Another access of the program is running in this destination right now (such as a download or a restore). Try again when it is finished.',
      target_host_key_changed: 'The server identifies itself with a different key than the one in the emergency file. Check the address.',
      state_unsupported: 'The program can’t open this version.',
      target_wrong_password: 'The backup password or the emergency key doesn’t match this backup.',
      signin_port_busy: 'Another program on this PC is using port 53682, which signing in with Microsoft needs, often another rclone. Quit it or restart the PC, then try again.',
      signin_failed: 'Signing in with Microsoft didn’t work. Try again. The text window of the program shows what went wrong.',
      signin_code_refused: 'Microsoft didn’t finish the sign-in. Choose “Sign in with Microsoft” again.',
      signin_not_found: 'This sign-in with Microsoft has expired. Choose “Sign in with Microsoft” again.',
      signin_timed_out: 'Signing in with Microsoft took too long. Choose “Sign in with Microsoft” again.',
      onedrive_no_drive: 'The program finds no OneDrive it can use for this Microsoft account: none or several. Sign in with another account.',
      gdrive_client_not_found: 'Google doesn’t know this client ID. Check that you entered it completely and correctly: it is in your emergency file and in what you saved when you created the Google access.',
      gdrive_client_wrong_type: 'This client ID belongs to a client that can’t sign in with a code. Use the client ID from your emergency file or the one you saved when you created the Google access.',
      gdrive_client_refused: 'Google refuses the access. Check client ID and client secret (from your emergency file or from what you saved when you created the Google access) and, in the Google Cloud Console, whether the client still exists and the “Google Drive API” is turned on.',
      gdrive_unreachable: 'Google isn’t reachable right now. Check the internet connection of the PC and try again.',
      gdrive_signin_not_found: 'This sign-in with Google has expired or was replaced by a newer one. Choose “Sign in with Google” again.',
      gdrive_signin_denied: 'Google didn’t finish the sign-in. Choose “Sign in with Google” again.',
      gdrive_signin_timed_out: 'The code expired before the sign-in with Google was finished. Choose “Sign in with Google” again.',
      gdrive_signin_failed: 'Google answered differently than the program expected. Try again. The text window of the program shows what went wrong.',
      gdrive_folder_twice: 'This Google Drive has two folders with this name that the program can see, and it doesn’t know which one is meant. Look in the file “Guide.txt” in the folder of the program under “From Google Drive”.',
      ...s3Texts,
      // The program only reads and has no bucket of its own to make: its own two sentences (review I3).
      s3_refused: 'The provider refuses the access. Check the ID and the secret part (complete, without spaces) and whether the access key may read this bucket.',
      s3_bucket_missing: 'This bucket doesn’t exist at this address. Check its name and whether it is in this location.',
    },
  },
};
