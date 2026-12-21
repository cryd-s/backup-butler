import type { AreaKind, BulkSkipReason } from '@api';
import type { Texts } from '../strings.de.ts';
import { bulkReasons, folderNotHereText, shortNames } from './base.ts';

export const setupPart: Pick<
  Texts,
  | 'setupBackup'
  | 'setupAssistant'
  | 'connect'
  | 'emergencyKey'
  | 'targetForm'
  | 'remoteForm'
  | 'usbForm'
  | 'nasForm'
  | 's3Form'
  | 'oneDrive'
  | 'googleAccess'
  | 'googleDrive'
  | 'space'
  | 'flow'
  | 'weeks'
  | 'amount'
  | 'timeline'
  | 'googleWay'
  | 'folderPicker'
  | 'bulk'
  | 'targetEntries'
> = {
  /** The first two steps after the first login: backup password and emergency key; the three after them are `setupAssistant`. */
  setupBackup: {
    step: (step: number) => `Step ${step} of 5`,
    password: {
      title: 'Set the backup password',
      intro:
        'This password encrypts all your backups. Without the password or the emergency key, nobody can read your backups, not even you.',
      password: 'Backup password',
      repeat: 'Repeat the backup password',
      hint: 'At least 10 characters. Use a different one than for signing in.',
      submit: 'Continue',
      errors: {
        tooShort: 'The backup password needs at least 10 characters.',
        mismatch: 'The passwords don’t match.',
        refused:
          'The backup password must not start or end with a space, and must not contain special characters that can’t be typed.',
      },
    },
    key: {
      title: 'Keep the emergency key safe',
      intro:
        'This key opens your backups if you forget the backup password. Print it or save it in a safe place, not on this server.',
      /** After a reload or a lost answer, in place of the key: it is shown again for the account password. */
      showAgain: 'Enter the password of your account to show the key.',
      saved: 'I have saved the key.',
      submit: 'Continue',
    },
  },
  /**
   * The assistant of the first start, steps 3 to 5 after backup password and emergency key: the destinations, what goes
   * where, the schedule of each destination.
   */
  setupAssistant: {
    back: 'Back',
    next: 'Continue',
    targets: {
      title: 'Create destinations',
      intro:
        'A destination is the place where your backups are kept: an empty folder on a different disk than your data, a USB disk, a NAS or storage on the internet. Create at least one. Two are safer, one of them away from home.',
      made: 'Destinations created',
      another: 'Add another destination',
    },
    entries: {
      title: 'What is backed up where?',
      intro:
        'Choose what to back up, and tick for each kind which destinations it goes to. For single entries you can change this later on the overview.',
      /** The name of the group of ticks, one per destination, of a kind. */
      saveIn: { folders: 'Back up folders to', docker: 'Back up containers to', vms: 'Back up VMs to' },
      /** The words on the two small buttons of a kind, and their full names. */
      all: 'All',
      none: 'None',
      allOf: { docker: 'Tick all containers', vms: 'Tick all VMs' },
      noneOf: { docker: 'Tick none of the containers', vms: 'Tick none of the VMs' },
      noFolders: 'No folder chosen yet.',
      noContainers: 'No container was found on this server.',
      noVms: 'No VM was found on this server.',
      dockerUnreachable: 'Docker can’t be reached right now. You can choose containers later on the overview.',
      vmsUnreachable: 'The VMs can’t be reached right now. You can choose them later on the overview.',
      /** A container is stopped for its backup: said once, where containers are ticked. */
      dockerNote: 'A container is stopped for its backup and started again afterwards.',
      vmsNote: 'A VM is shut down for its backup and started again afterwards.',
      nothingChosen: 'You haven’t chosen anything to back up yet. You can also do that later on the overview.',
      /** Above the buttons after an order the server did not carry out in full; then "Continue" goes on. */
      goOn: '“Continue” takes you to the next step all the same.',
    },
    schedule: {
      title: 'Schedule for each destination',
      intro: (rhythm: string) =>
        `Set when each destination is backed up to. The overall schedule (${rhythm}) is suggested; a destination you leave as it is keeps following it.`,
      /** Every destination keeps the same numbers. */
      keepsAll: (d: number, w: number, m: number) =>
        `Every destination keeps ${d} daily, ${w} weekly and ${m} monthly versions.`,
      keepsOne: (target: string, d: number, w: number, m: number) =>
        `${target} keeps ${d} daily, ${w} weekly and ${m} monthly versions.`,
      keepsWhere: 'You can change that later under “Settings” › “Destinations” › your destination › “How long to keep”.',
      done: 'Done',
    },
  },
  /**
   * "Connect an existing backup" (Etappe 7, Design 3.6): the choice before the three steps, and the way of a new, empty
   * installation into an existing backup. `day`: the date (formatDate), `clock`: formatTimeOfDay.
   */
  connect: {
    choiceTitle: 'How would you like to start?',
    choiceNew: 'Set up new',
    choiceNewHint: 'You set up the app for the first time.',
    choiceConnect: 'Connect an existing backup',
    choiceConnectHint:
      'Your old server is gone, but its backups still exist. The app gets its settings back from a backup.',
    whereTitle: 'Where is your backup?',
    whereIntro:
      'Choose a destination that your old server backed up to, and enter it the way you did when you created it. One destination is enough; the app finds the others by itself afterwards.',
    secretLabel: 'Backup password or emergency key',
    secretHint: 'You type the emergency key from the printout; hyphens and spaces don’t matter.',
    /** Under the field when "Open backup" is pressed with nothing typed; nothing is sent then. */
    secretMissing: 'Type your backup password or your emergency key.',
    /** Under the folder field of a form in the mode connect, in place of "The folder must be empty". */
    folderHint: 'Choose the folder where your backup is.',
    open: 'Open backup',
    opening: 'The app is opening the backup and checking your destinations. This can take a few minutes.',
    foundTitle: 'Found',
    foundWhen: (day: string, clock: string, server: string) => `Settings from ${day} at ${clock}, from the server “${server}”.`,
    foundCounts: (folders: number, containers: number, vms: number, targets: number) =>
      `${folders} ${folders === 1 ? 'folder' : 'folders'}, ${containers} ${containers === 1 ? 'container' : 'containers'}, ${vms === 1 ? '1 VM' : `${vms} VMs`}, ${targets === 1 ? '1 destination' : `${targets} destinations`}.`,
    /** After the name of a destination in the list of what was found. */
    targetReachable: 'reachable',
    targetUnreachable: 'not reachable from here. You can check or remove it later under “Settings”.',
    targetSigninNeeded:
      'The sign-in has expired. After you take over the settings, sign in again under “Settings” with “Sign in again”.',
    targetWrongSecret: 'can’t be opened with this password or key.',
    hostDiffers: (oldName: string, newName: string) =>
      `Your new server is called “${newName}”, the old one was called “${oldName}”. The app keeps backing up under the old name, so that old and new versions belong together.`,
    keyTitle: 'Your emergency key',
    keyIntro: 'Type the emergency key from the printout. Then the printout stays valid, and the app shows you the same key later.',
    keyLost: 'I no longer have the key',
    /** Under the key field when "Continue" is pressed with nothing typed; nothing is sent then. */
    keyMissing: 'Type your emergency key.',
    /** Under the key field when the server refuses the key for its form (invalid_input, field emergencyKey). */
    keyMalformed: 'That doesn’t look like an emergency key. Check that you typed all of it, without typos.',
    /** Back at step A after a new key was shown (after "Back" or when the connecting ran out): that key opens nothing. */
    keyVoid: 'The emergency key that was just shown is no longer valid. Throw the printout away.',
    keyNew:
      'The app has made a new emergency key and puts it in every destination. Print it. Your old key still opens the backups; if you find it again, keep both or destroy the old one.',
    keyAsPassword:
      'You typed the emergency key. The app also uses it as the backup password. Your old backup password still opens your backups, but destinations you create from now on can only be opened with the emergency key.',
    takeOver: 'Take over',
    takeOverHint:
      'The app takes over your folders, containers, VMs, destinations and notifications. All items are then turned off, so that nothing is overwritten before you have restored. Notifications stay turned on. The log of the old server doesn’t come along. If your old server is still running, it stops backing up to these destinations after its next backup, as soon as the first backup has run here.',
    back: 'Back',
    after:
      'The settings have been taken over. All items are turned off. Under “Restore”, restore what you need. Then turn the items back on; only then does the app back up.',
    /** The box of the overview after "Continue without settings" (connectHint 'without'): nothing was taken over. */
    afterWithout:
      'The destination is connected, without settings. You can find your earlier items under “Restore” in the removed items. Create again what the app should back up; only then does it back up.',
    afterClose: 'Got it',
    withoutSettings: 'Continue without settings',
    /** The step `connected` in the log (formatStep). */
    logConnected: (day: string, clock: string, server: string) =>
      `Settings from ${day} at ${clock} from the server “${server}” taken over. All items are turned off.`,
  },
  /** The emergency key on screen, in the downloaded file and on paper. */
  emergencyKey: {
    download: 'Download',
    print: 'Print',
    sheetTitle: 'Emergency key for Backup Butler',
    purpose: 'This key opens your backups if you forget the backup password.',
    typeExactly: 'Enter it exactly as it is written here, with capital letters and hyphens.',
    /** In the file and on paper only, after typeExactly: the print shows no difference between 0 and O. */
    lookAlikes:
      'A round character is always the digit zero, a plain vertical stroke is always the digit one. The letters O, I and L don’t appear in the key.',
    fileName: 'unraid-backup-notfallschluessel.txt',
  },
  targetForm: {
    name: 'Name',
    defaultName: 'Local disk',
    folder: 'Folder',
    noFolder: 'None chosen yet',
    choose: 'Choose folder',
    busy: 'Creating destination …',
    /** Under the button while the destination is set up: restic hashes the passwords, several seconds even on a fast machine. */
    busyHint: 'This usually takes less than a minute. The app is setting up the encryption for this destination.',
    folderMissing: 'Choose a folder first.',
    /** The label of the choice of what kind of destination to add. */
    kind: 'Type of destination',
    /** Under the folder field: the dialog makes a new folder. */
    folderHint: 'The folder must be empty. With “New folder” you create one in the folder picker.',
  },
  /** The form of a destination over SFTP: the Storage Box or any SFTP server. */
  remoteForm: {
    defaultNames: { storagebox: 'Storage Box', sftp: 'SFTP' },
    storageboxHost: 'Address of the Storage Box',
    host: 'Address',
    port: 'Port',
    user: 'User',
    password: 'Password',
    auth: 'Sign-in',
    authKey: 'With key (recommended)',
    authPassword: 'With password',
    storageboxPath: 'Folder on the box',
    path: 'Folder',
    advanced: 'Advanced',
    passwordNote:
      'Write down the password of the sub-account. The app only needs it now; afterwards it signs in with its key. To reach your backups without this server, you will need it again; in the Hetzner console you can also set a new one.',
    /**
     * A Storage Box with the login by password: the app keeps the password, the owner still needs it in an emergency.
     * Etappe 8 (Design 2.8): a new one goes in with "Change access".
     */
    passwordNoteSaved:
      'The app saves the password of the sub-account and signs in with it. Write it down anyway: to reach your backups without this server, you will need it again. If you set a new one in the Hetzner console, enter it afterwards under “Settings” › “Destinations” with “Change access”.',
    uploadLimit: 'Upload at most',
    uploadLimitHint:
      'Applies by day and by night. About half of what your internet contract gives for uploading is a good value. Leave it empty for no limit.',
    test: 'Test connection',
    testing: 'Checking the connection …',
    connected: (total: string, free: string) => `Connected. ${total}, ${free} of it free.`,
    connectedNoSpace: 'Connected. The server doesn’t report the free space.',
    notConnected: 'No connection. Check the connection and whether access from outside is turned on.',
    submit: 'Create destination',
    busy: 'Creating destination …',
    done: 'Done',
    keyFallback:
      'Signing in with a key didn’t work with your Storage Box. The app signs in with the password.',
    keyFallbackSftp:
      'Signing in with a key didn’t work with your server. The app signs in with the password.',
    /** Spec 2.5. The names in quotation marks are those of the spec; whether the Hetzner console writes them exactly like this is checked in the acceptance test. */
    storageboxHelp:
      'Create a sub-account of its own for the app: in the Hetzner console, add a sub-account to your Storage Box, choose a new folder as the directory, and turn on “SSH support” and “External reachability”. Enter the address and the password of the sub-account here.',
    errors: {
      host: 'Enter the address.',
      user: 'Enter the user.',
      password: 'Enter the password.',
      port: 'The port is a whole number from 1 to 65535.',
      name: 'Give the destination a name.',
    },
  },
  /** The form of a USB drive (UsbTargetForm.tsx); its name and "Create destination" as the local form's (targetForm). */
  usbForm: {
    defaultName: 'USB drive',
    folder: 'Folder on the USB drive',
    folderHint:
      'Plug the drive into the server and, in Unraid under “Unassigned Devices”, turn on “Auto mount” for it. Then choose an empty folder on the drive; with “New folder” you create one. So that your Windows PC can read the drive in an emergency, format it there as NTFS beforehand.',
  },
  /**
   * The form of a NAS or PC on the home network (NasTargetForm.tsx): each label, below it its hint. "Test connection",
   * its answers and "Create destination" as the remote form's (remoteForm).
   */
  nasForm: {
    defaultName: 'NAS',
    /** Above the fields. */
    intro:
      'The app connects to the Windows share of the device by itself. It is best to create a user of its own there for the app, who may only write to this share. A PC must be turned on at backup time and must not be asleep. If the device offers only NFS, or the share is already mounted in Unraid (under /mnt/remotes), choose it as “Local folder” instead.',
    host: 'Address',
    /** Etappe 10: a whole address is spread over the fields when the field is left (web/src/nas-address.ts). */
    hostHint:
      'The name of the device on your home network or its IP address. You can also paste the whole address, for example \\\\nas\\backup; the app spreads it over the fields.',
    share: 'Share',
    shareHint: 'The name of the shared folder, as it appears under the device in Explorer.',
    /** Etappe 10: the choice under the share, in the form and in "Change access"; `guestHint` in place of user and password. */
    login: 'Sign-in',
    loginUser: 'With user name and password',
    loginGuest: 'Without sign-in',
    guestHint:
      'For a share that lets everyone on your home network in without a password. Then everyone on your home network can also delete your backups there. Nobody can read them without your backup password or the emergency key.',
    user: 'User',
    password: 'Password',
    passwordHint:
      'The app saves the password on the server and signs in with it. If you change it on the device, enter it again on the card of the destination with “Change access”.',
    path: 'Folder in the share',
    /** "Test connection" when the device tells no space. */
    connectedNoSpace: 'Connected. The device doesn’t report the free space.',
    /** Under a field the server or the form refused (invalid_input at host, share, user, password). */
    errors: {
      host: 'Enter the name of the device or its IP address.',
      share: 'Enter the name of the share, without \\ and /.',
      user: 'Enter the user without spaces.',
      password: 'Enter the password.',
    },
  },
  /**
   * The form of an S3 store (S3TargetForm.tsx): each label, below it its hint. The names of the providers and the words
   * of their consoles stand as the providers write them (H22). "Test connection", its answers, "Upload at most"
   * and "Create destination" as the remote form's (remoteForm). The program uses the same labels.
   */
  s3Form: {
    provider: 'Provider',
    providers: { hetzner: 'Hetzner Object Storage', b2: 'Backblaze B2', wasabi: 'Wasabi', other: 'Other provider' },
    defaultNames: { hetzner: 'Hetzner Object Storage', b2: 'Backblaze B2', wasabi: 'Wasabi', other: 'S3' },
    /** Only Hetzner. */
    location: 'Location',
    locations: { fsn1: 'Falkenstein', nbg1: 'Nuremberg', hel1: 'Helsinki' },
    /** Every provider but Hetzner. */
    endpoint: 'Address of the storage',
    bucket: 'Bucket',
    bucketHint: 'Create it first in your provider’s web console. The app doesn’t create one.',
    accessKeyId: 'Access key: ID',
    secretAccessKey: 'Access key: secret part',
    secretAccessKeyHint:
      'The app saves the key on the server and doesn’t show it again. Keep the ID and the secret part together with your emergency key: to reach your backups without this server, you will need them again; otherwise you create a new key with the provider.',
    path: 'Folder in the bucket',
    advanced: 'Advanced',
    /** Under "Advanced", only "Other provider". */
    region: 'Region',
    regionHint: 'Only if your provider names one.',
    /** "Test connection": an S3 store tells no free space. */
    connectedNoSpace: 'Connected. An S3 storage doesn’t report the free space; you pay for what you use.',
    /** For each provider (not "Other provider"): where its key is made. */
    keyHelp: {
      hetzner:
        'You create the access key in the Hetzner Console under Object Storage, in the S3 credentials. Hetzner shows the secret part only once.',
      b2: 'At Backblaze, under “Application Keys”, create a key just for this bucket: “keyID” is the ID, “applicationKey” is the secret part. The master key of the account doesn’t work. For the bucket, choose “Keep only the last version”; otherwise everything the app removes stays behind as an old version and keeps costing money.',
      wasabi: 'At Wasabi under “Access Keys”: “Access Key” is the ID, “Secret Key” is the secret part.',
    },
    /** Under a field the server or the form refused (invalid_input at endpoint, bucket, accessKeyId, secretAccessKey). */
    errors: {
      endpoint: 'Enter the address without https://, the way your provider gives it.',
      endpointB2: 'The address has the form s3.REGION.backblazeb2.com. At Backblaze you find it under “Buckets” as “Endpoint”.',
      endpointWasabi: 'The address has the form s3.REGION.wasabisys.com.',
      bucket: 'The name has 3 to 63 characters: letters, digits, period and hyphen.',
      /** The ID and the secret part alike. */
      key: 'Copy the value completely, without spaces.',
      /** invalid_input at region (only "Other provider", under "Advanced"). */
      region: 'The region consists of lowercase letters, digits and hyphens, the way your provider gives it.',
      /** invalid_input at path (the folder in the storage area). */
      path: 'The folder can’t be called that. Use letters, digits, hyphen, underscore, period and slash; “#”, “?”, “%”, “\\” and “..” don’t work.',
    },
  },
  /** The form of a destination in OneDrive and the steps of signing in at Microsoft. */
  oneDrive: {
    defaultName: 'OneDrive',
    path: 'Folder in OneDrive',
    pathHint: 'The app creates the folder in your OneDrive if it doesn’t exist yet. Never delete, move or open anything in it by hand.',
    pathError: 'The folder may only contain letters, digits, spaces and - _ . ( ), in at most three parts with / between them, each up to 100 and together up to 200 characters. Each part starts with a letter or a digit and doesn’t end with a period or a space.',
    help: 'The app needs access to your OneDrive. Microsoft grants it for all your files; the app only works in the folder you give here.',
    signInHeading: 'Signing in with Microsoft',
    signIn: 'Sign in with Microsoft',
    starting: 'Preparing the sign-in …',
    openPage: 'Open sign-in page',
    step1: 'Choose “Open sign-in page”. A new tab opens at Microsoft. Sign in there with the Microsoft account whose OneDrive should hold the backups. If Microsoft asks whether “rclone” may access your files, agree. rclone is the tool the app uses to reach OneDrive.',
    step2: 'After that, the new tab shows an error page, for example “This site can’t be reached”. That is correct: the sign-in is in the address of this page.',
    step3: 'Copy the whole address from the address bar of this tab (it starts with http://localhost:53682/?code=), paste it here and choose “Finish sign-in”. Do it right away: the address is only valid for a few minutes and only once.',
    waitNote: 'The app waits 15 minutes for the address. After that, choose “Sign in with Microsoft” again.',
    address: 'Address of the page you ended up on',
    addressMissing: 'Paste the address first.',
    finish: 'Finish sign-in',
    finishing: 'Finishing the sign-in …',
    signedIn: 'Signed in with Microsoft.',
    folderNew: 'The folder doesn’t exist yet; the app creates it.',
    folderEmpty: 'The folder is empty; the app creates the destination in it.',
    folderTarget: 'The folder already holds a destination of this app. The app takes it over if your backup password fits.',
    signInFirst: 'Sign in with Microsoft first.',
    notConnected: 'No connection to OneDrive. Check the internet connection of the server and try again in a few minutes.',
    connectedNoSpace: 'Connected. OneDrive doesn’t report the free space.',
  },
  /** "Google access" in the settings: the client of the owner's own project at Google. */
  googleAccess: {
    heading: 'Google access',
    open: 'Open page at Google',
    copy: 'Copy',
    copied: 'Copied',
    copyByHand: 'Select the text and copy it with Ctrl+C.',
    chooseFile: 'Choose file from Google',
    byHand: 'Enter the two values by hand instead',
    fileRead: (clientId: string) => `Read: ${clientId}. The client secret is included.`,
    fileNotGoogle: 'That isn’t the file from Google. Choose the file you got in step 2 with “Download JSON”. It is usually called client_secret_….json.',
    fileNoSecret: 'The client secret is missing in this file. Download the file again in step 2 or enter the two values by hand.',
    savedNext: 'Now you can create your Google Drive as a destination: with the button below. Keep the file from Google together with your emergency key.',
    stepsAgain: 'Show the steps at Google again',
    clientId: 'Client ID',
    clientSecret: 'Client secret',
    clientIdHint: 'Ends with .apps.googleusercontent.com.',
    clientSecretHint: 'The app doesn’t show it again after saving. Keep it together with your emergency key; you also need it to reach your backups without this server.',
    save: 'Save',
    saving: 'Checking at Google …',
    saved: 'Saved. Google knows the client, and it can sign in with a code.',
    none: 'No Google access entered yet.',
    current: (clientId: string) => `Entered: ${clientId}`,
    replace: 'Replace',
    remove: 'Remove',
    removing: 'Removing …',
    removed: 'The Google access has been removed.',
    replaceNote: 'As long as there is a destination in Google Drive, the app only accepts a new client secret for the same client ID.',
    clientIdError: 'The client ID looks like this: digits, a hyphen, letters and digits, then .apps.googleusercontent.com. Copy it completely from the Google Cloud Console.',
    clientSecretError: 'The client secret has 10 to 100 characters without spaces. Copy it completely from the Google Cloud Console.',
  },
  /** The form of a destination in Google Drive and the steps of signing in at Google. */
  googleDrive: {
    defaultName: 'Google Drive',
    path: 'Folder in Google Drive',
    pathHint: 'A folder directly in “My Drive”: one that doesn’t exist yet (the app creates it), or one that this app created. Never delete or move anything in it by hand.',
    pathError: 'The folder may only contain letters, digits, spaces and - _ . ( ), without / in the middle, up to 100 characters. It starts with a letter or a digit and doesn’t end with a period or a space.',
    help: 'In your Google Drive, the app only sees the folders and files it created itself.',
    accessFirst: 'For Google Drive, the app first needs an access of its own at Google. Go through the four steps here. If you already have the file from Google, go straight to step 4.',
    signInHeading: 'Signing in with Google',
    signIn: 'Sign in with Google',
    starting: 'Preparing the sign-in …',
    step1: 'Open this page, on this PC or on your phone:',
    step2: 'Enter this code there:',
    step3: 'Sign in with the Google account whose Google Drive should hold the backups, and allow access. This page notices by itself when you are done.',
    waiting: (until: string) => `Waiting for the sign-in with Google … The code is valid until ${until}.`,
    /** Under the code while the page asks on through failures that pass (no answer, a 5xx, timed_out). */
    notAnswering: 'The app can’t be reached right now or reports an error. The code is still valid, and this page keeps asking.',
    cancel: 'Cancel',
    signedIn: 'Signed in with Google.',
    folderNew: 'There is no folder with this name that the app created; the app creates it. If you created a folder with this name yourself, use a different name.',
    folderEmpty: 'The folder is empty; the app creates the destination in it.',
    folderTarget: 'The folder already holds a destination of this app. The app takes it over if your backup password fits.',
    signInFirst: 'Sign in with Google first.',
    notConnected: 'No connection to Google Drive. Check the internet connection of the server and try again in a few minutes.',
    connectedNoSpace: 'Connected. Google Drive doesn’t report the free space.',
    emergencyFolder: 'Folder in Google Drive',
    emergencyClientId: 'Client ID',
    emergencyClientSecret: 'Client secret: it is in the emergency file',
  },
  /** Etappe 11: "Space per destination" (T3.2). */
  space: {
    full: (percent: number, free: string, total: string) => `${percent}% full, ${free} free of ${total}`,
    used: (used: string) => `${used} used`,
    unknown: 'Size unknown',
    percent: (percent: number) => `${percent}%`,
  },
  /** Etappe 11: the map "What goes where" (T4.4, T4.5). */
  flow: {
    title: 'What goes where',
    area: { folders: 'Folders', docker: 'Docker', vms: 'VMs' },
    areasList: 'Types',
    targetsList: 'Destinations',
    goesTo: (area: string, targets: string) => `${area}: backed up to ${targets}`,
    nothingOn: { folders: 'No folder turned on yet.', docker: 'No container turned on yet.', vms: 'No VM turned on yet.' },
    nothingOnName: (area: string) => `${area}: nothing turned on yet`,
    noTicks: (area: string) => `${area}: no destination selected yet`,
    kind: { local: 'Local folder', usb: 'USB drive', nas: 'NAS or PC', storagebox: 'Storage Box', sftp: 'SFTP', onedrive: 'OneDrive', gdrive: 'Google Drive', s3: 'S3 storage' },
    state: {
      ok: 'OK',
      warning: (areas: string | null) => (areas === null ? 'Warning' : `Warning at ${areas}`),
      error: (areas: string | null) => (areas === null ? 'Error' : `Error at ${areas}`),
    },
    checking: 'being checked …',
    running: (item: string, percent: number | null) => (percent === null ? item : `${item}, ${percent}%`),
    runningLine: (item: string, percent: number | null) => (percent === null ? `running: ${item}` : `running: ${item}, ${percent}%`),
    linkProblem: (target: string, state: string) => `${target}: ${state}`,
    targetName: (name: string, kind: string, state: string, space: string) => `${name}, ${kind}: ${state}. ${space}`,
    noTarget: 'No destination yet. Under “Settings” › “Destinations”, decide where your backups go.',
    addTarget: 'Add destination',
  },
  /** Etappe 11: "The last 4 weeks" (T4.7). */
  weeks: {
    title: 'The last 4 weeks',
    weekdayHead: ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'],
    weekdayShort: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    weekOf: (date: string) => `Week of ${date}`,
    field: (weekday: string, date: string, word: string, today: boolean) => `${weekday}, ${date}${today ? ', today' : ''}: ${word}`,
    none: 'no backup',
    legend: { ok: 'OK', warning: 'Warning', error: 'Error', off: 'Cancelled or interrupted', none: 'no backup' },
    /** n: the days shown (22 to 28, L2); parts: only the parts with a count > 0, in the order of `count`: "25 days: 22 OK, 2 with warning, 1 without backup." */
    summary: (n: number, parts: string[]) => `${n} days: ${parts.join(', ')}.`,
    count: {
      ok: (n: number) => `${n} OK`,
      warning: (n: number) => `${n} with warning`,
      error: (n: number) => `${n} with error`,
      interrupted: (n: number) => `${n} interrupted`,
      cancelled: (n: number) => `${n} cancelled`,
      none: (n: number) => `${n} without backup`,
    },
    problem: (weekday: string, date: string, word: string) => `${weekday}, ${date}: ${word}`,
    toLog: 'View these runs',
    allGood: 'In the last 4 weeks, every backup ran without a warning and without an error.',
    noRuns: 'In the last 4 weeks, no backup has run yet.',
  },
  /** Etappe 11: "Amount backed up" (T4.8). */
  amount: {
    title: 'Amount backed up',
    end: (date: string, value: string) => `${date}: ${value}`,
    alt: (last: string, lastDay: string, diff: string, firstDay: string, direction: 'more' | 'less' | 'same') =>
      direction === 'same'
        ? `Amount backed up: ${last} on ${lastDay}, the same as on ${firstDay}.`
        : `Amount backed up: ${last} on ${lastDay}, ${diff} ${direction === 'more' ? 'more' : 'less'} than on ${firstDay}.`,
    empty: 'The curve of the amount backed up will appear here. From now on, the app notes after every backup how much is backed up. From the second day with a backup, the curve is shown here.',
  },
  /** Etappe 11: "The next 24 hours" (T5.8, L3). */
  timeline: {
    title: 'The next 24 hours',
    now: 'now',
    today: (clock: string) => `today ${clock}`,
    tomorrow: (clock: string) => `tomorrow ${clock}`,
    soon: 'soon',
    item: (when: string, area: string, targets: string) => `${when} ${area} → ${targets}`,
    error: 'What is scheduled can’t be loaded right now.',
    noTarget: 'No destination yet, so nothing is scheduled yet.',
    nothingTicked: 'No item goes to a destination yet, so nothing is scheduled.',
    next: (date: string, clock: string, area: string, target: string) =>
      `No backup is scheduled in the next 24 hours. The next one: on ${date} at ${clock}, ${area} → ${target}.`,
    none: 'No backup is scheduled. Everything runs only manually.',
    unreadable: (target: string, area: string) =>
      `The schedule of ${area} for ${target} can’t be read. Set it again in the “Schedule by type” table.`,
  },
  /** Etappe 11: the guided page to the Google access (T6). The steps themselves are `googleWay` below. */
  googleWay: {
    title: 'Connect Google Drive',
    back: 'Back to the destinations',
    intro: 'For Google Drive, the app needs an access of its own at Google. You create it once, in four steps, in about 5 minutes.',
    account: 'Sign in at Google with the account whose Google Drive should hold the backups. The names of the buttons are written here as Google calls them. If one is called something slightly different, take the one that fits best.',
    changes: 'Google changes its pages now and then. If one looks different from the picture, look for the button with the same name.',
    track: 'The four steps',
    stations: ['Create project', 'Create access', 'Turn on Drive', 'Choose file'],
    station: (n: number, label: string, done: boolean) => `${n}. ${label}${done ? ', done' : ''}`,
    stepOf: (n: number, total: number) => `Step ${n} of ${total}`,
    copyLabel: 'To copy',
    newTab: '(opens a new tab)',
    prev: 'Back',
    next: 'Continue',
    savedGo: 'Create Google Drive as a destination',
  },
  folderPicker: {
    roots: { shares: 'Shares', data: 'Server', pc: 'This PC' },
    loading: 'Loading folders …',
    empty: 'No subfolders.',
    take: 'Use this folder',
    /** Only in the picker for a destination. */
    newFolder: 'New folder',
    newFolderName: 'Name of the new folder',
    create: 'Create',
    /** Closes only the small form; the dialog's own button is "Cancel". */
    dontCreate: 'Don’t create',
    /** Under the field while the folder is made: why its buttons are locked. */
    creating: 'Creating folder …',
    /** Why "New folder" is locked at the root and one level below. */
    newFolderNotHere: folderNotHereText,
    newFolderNoName: 'Enter a name.',
    newFolderBadName:
      'The name must not contain a slash, must not start with a period and must not be longer than 100 characters.',
    /** The disk did not answer in time: the folder may exist all the same, so the list is loaded again. */
    newFolderTimedOut:
      'The disk didn’t answer in time. The folder may have been created anyway: look in the list before you try again.',
    /** The name of the tick in front of a folder, where several are chosen at once. */
    pick: (name: string) => `Select ${name}`,
    /** Beside a folder that is backed up already: its tick is locked. */
    alreadyAdded: 'already added',
    /** The button that takes the folder shown, where the folders chosen are left out of a backup. */
    takeLeaveOut: 'Leave out this folder',
  },
  /** Many items at once (Etappe 9, Design 8 and 10). Lists of names: at most four in full (R13); one name has its own form. */
  bulk: {
    select: 'Select several',
    selectAll: 'Select all',
    selected: (n: number) => `${n} selected`,
    pick: (name: string) => `Select ${name}`,
    on: 'Turn on',
    off: 'Turn off',
    targets: 'Destinations …',
    done: 'Done',
    /** Folders only: the picked folders are removed after one question, their backups always stay. */
    removeFolders: {
      button: 'Remove …',
      title: (n: number, name: string) => (n === 1 ? `Remove “${name}”?` : `Remove ${n} folders?`),
      text: (n: number) => (n === 1 ? 'The folder will no longer be backed up.' : 'The folders will no longer be backed up.'),
      /** Quiet, under the sentence where the backups are found (t.overview.removing.keepText). */
      onlyKeep: 'Deleting backups is only possible one folder at a time: in its entry under “Remove”.',
      submit: (n: number) => (n === 1 ? 'Remove folder' : `Remove ${n} folders`),
      /** Before the refusal when the folders before it were removed. */
      soFar: (done: number, total: number) => `${done} of ${total} folders have been removed.`,
      /** The folder that was refused: its name before the reason. */
      failedFor: (name: string, reason: string) => `“${name}”: ${reason}`,
      done: (n: number) => (n === 1 ? '1 folder removed.' : `${n} folders removed.`),
    },
    /** What the sign behind a name says before its notes, for screen readers: "Note" the (i), "Important" the warning. */
    hint: { info: 'Note', warn: 'Important' },
    /** "3 folders", "1 container", "2 VMs", "1 VM". */
    count: (n: number, kind: AreaKind) =>
      `${n} ${kind === 'vms' ? (n === 1 ? 'VM' : 'VMs') : kind === 'docker' ? (n === 1 ? 'container' : 'containers') : n === 1 ? 'folder' : 'folders'}`,
    targetsTitle: (what: string) => `Destinations for ${what}`,
    onTitle: (what: string) => `Turn on ${what}`,
    add: 'Add these destinations',
    remove: 'Take away these destinations',
    has: (k: number, n: number) => `already has: ${k} of ${n}`,
    apply: 'Apply',
    holds: (target: string, names: string[]) =>
      names.length === 1
        ? `For the backup to ${target}, the app stops this container briefly and starts it again afterwards: ${names[0]}.`
        : `For the backup to ${target}, the app stops these containers briefly and starts them again afterwards: ${shortNames(names)}.`,
    holdsWith: (names: string[]) =>
      names.length === 1
        ? `Also stopped, because another container needs it: ${names[0]}.`
        : `Also stopped, because another container needs them: ${shortNames(names)}.`,
    /** Only containers held along, none of its own for this destination (one of them waits for its first upload). */
    holdsWithOnly: (target: string, names: string[]) =>
      names.length === 1
        ? `For the backup to ${target}, the app also stops this container, because another container needs it: ${names[0]}.`
        : `For the backup to ${target}, the app also stops these containers, because another container needs them: ${shortNames(names)}.`,
    shutdowns: (target: string, names: string[]) =>
      names.length === 1
        ? `For the backup to ${target}, the app shuts down this VM and starts it again afterwards: ${names[0]}.`
        : `For the backup to ${target}, the app shuts down these VMs and starts them again afterwards: ${shortNames(names)}.`,
    folderUpload: (names: string[], target: string, size: string, speed: string, duration: string, measured: boolean) =>
      names.length === 1
        ? `The first backup uploads ${names[0]} (${size}) to ${target}. At ${measured ? 'about' : 'no more than'} ${speed}, that takes ${duration} in one go. Other backups still run in the meantime: the upload pauses for them and continues afterwards.`
        : `The first backup uploads ${shortNames(names)} to ${target}, ${size} in total. At ${measured ? 'about' : 'no more than'} ${speed}, that takes ${duration} in one go. Other backups still run in the meantime: the upload pauses for them and continues afterwards.`,
    folderUploadNoTime: (names: string[], target: string) =>
      `The first backup uploads ${shortNames(names)} to ${target}. How long it takes depends on your connection. Other backups still run in the meantime: the upload pauses for them and continues afterwards.`,
    firstCopies: (target: string, names: string[]) =>
      names.length === 1
        ? `The first copy to ${target} uploads all of ${names[0]} once. ${names[0]} keeps running meanwhile.`
        : `The first copy to ${target} uploads all of ${shortNames(names)} once. They keep running meanwhile.`,
    dropped: (target: string, names: string[]) =>
      names.length === 1
        ? `${target} is dropped for: ${names[0]}. The versions stay there, and you can still restore them. The app no longer removes old versions there.`
        : `${target} is dropped for: ${shortNames(names)}. Their versions stay there, and you can still restore them. The app no longer removes old versions there.`,
    /** "Not changed: Sonarr (Docker is not answering right now)." (R12): the brackets are always set, also in the dialog. */
    skipped: (entries: { name: string; reason: BulkSkipReason }[]) =>
      `Not changed: ${shortNames(entries.map((entry) => `${entry.name} (${bulkReasons[entry.reason]})`))}.`,
    /** Why an item was left as it was; the sentence `skipped` puts it in brackets behind the name. */
    reasons: bulkReasons,
    doneAll: (n: number) => (n === 1 ? '1 item changed.' : `${n} items changed.`),
    nothing: 'Everything was already like this.',
    working: 'A backup is running right now. What you turned on or added applies from the next backup. What you turned off is skipped by the running backup if it hasn’t got to it yet. The running backup may still back up a folder once more to a destination you took away from it.',
    /** A new question after a yes: the server's plan is not the one that was read. */
    changedMeanwhile: 'Something has changed in the meantime. Please read the question again.',
    /** After an error answer (500) of the bulk call: the call writes all or nothing. */
    notChanged: 'Nothing was changed.',
    /** The server refused the selection as it stands (400): something changed meanwhile. */
    outdated: 'Something has changed in the meantime, so this selection no longer works. Nothing was changed. Please select again.',
    /** More than 4 names: the first 2 and the rest counted ("Documents, Photos and 3 more"). */
    andMore: (first: string, n: number) => `${first} and ${n} more`,
  },
  /** "What should go to <destination>?" (Etappe 9, Design 8.3). */
  targetEntries: {
    title: (target: string) => `What should go to ${target}?`,
    intro: 'Select what should be backed up to this destination. What already goes there is selected.',
    all: (area: string, n: number) => `All ${area} (${n})`,
    single: 'individually',
    off: (name: string) => `${name} (off)`,
    offNote: 'Containers and VMs that are turned off aren’t listed here. If you turn on a new one in the Overview, the destinations that all turned-on ones share are already selected.',
    later: 'Later',
  },
};
