# Backup Butler for Unraid®

Backup Butler backs up your Unraid® server and brings your files back when you need them. You use it in your web browser. It runs as one Docker container.

*Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or sponsored by Lime Technology, Inc.*

It is made for people who run a server at home and want a backup they can understand: no command line, plain words, and a way back even if the server itself is gone.

## What it backs up

- **Folders and shares** of your server.
- **Docker containers**, together with their data (the container's settings and its app data).
- **Virtual machines (VMs)**, together with their disks.

Backups are encrypted and kept in versions, so you can go back to how a folder looked on a given day. They can go to:

- a folder or share on the server
- a USB drive
- a NAS or a PC on your home network (a Windows share, with or without a password)
- an SFTP server (for example a Hetzner Storage Box)
- S3 storage (for example Wasabi or Backblaze)
- OneDrive
- Google Drive (this one needs a free Google Cloud project of your own; the app walks you through its four steps)

Under the hood it uses [restic](https://restic.net/) for the backups and [rclone](https://rclone.org/) to reach some of the destinations. Your backups are ordinary restic repositories: you never depend on this app to read them.

## What makes it different

- **Plain language.** Every screen says what it does and what will happen before you click.
- **Restore without the server.** A restore program for Windows, macOS and Linux reads your backups even when the server is dead. No commands needed. You download it [here](#download-the-restore-program).
- **Emergency key.** The app creates a second key for your backups and asks you to print it or keep it away from the server. With your backups and either the backup password or this key, you get your data back.
- **Monthly check.** Once a month the app reads the structure of every backup and a sample of the stored data back from the destination, and tells you if something is damaged.
- **Trial restore.** Once a month the app also restores a few small files from every destination, compares them with the backup and deletes them again.
- **Notifications** by email (through your own mailbox), to Home Assistant, through your own Telegram bot, and through ntfy, Gotify or Discord: on errors, on warnings, after each backup and as a weekly summary.
- **Sign of life.** After each backup run the app can call a watching service such as Healthchecks, which warns you when the call stays away, for example because the whole server is down.
- **Warning on unusual backups.** The app tells you when a backup had far more new data or took far longer than usual.
- **Unraid flash drive.** If you want, the app backs it up too. You restore it to another folder, never directly onto the drive.

## Status: beta

This is a beta. The app is new: so far it has run on one home server, the author's. On every change the automated tests back up and restore real files with restic, and the finished image has to back up and restore once before it is published. Tests cannot know your hardware or your provider, though.

Please try a restore before you rely on it, and keep a second copy of what you cannot replace until you trust it.

What is not tried much yet:

- **The restore program with OneDrive and Google Drive.** In the author's own try with OneDrive it was very slow. It now reads the destination far less often, but how fast it is with a real account has not been measured yet. The text window of the program shows how long each reading takes; `Guide.txt` in its folder says where to find it.
- **Big Docker containers.** A container stays stopped while it is backed up, and that can take long. With **Leave out folders …** you keep out what you can get back another way, such as caches or downloaded artwork.
- **Hardware and providers the author does not have.** NAS models, S3 providers and SFTP servers differ.

If something does not work, or something is missing, please say so: see [Problems and wishes](#problems-and-wishes). A report that something works for you is welcome too.

## Install

### From the Apps tab

Open the **Apps** tab of your server, search for **Backup Butler** and click **Install**. Check the folders on the next page and click **Apply**.

### By hand with the template

If the app is not in the list yet, download the template file `templates/backup-butler.xml` from the repository [cryd-s/docker-templates](https://github.com/cryd-s/docker-templates) and copy it into `/boot/config/plugins/dockerMan/templates-user/` on your server. Then open the **Docker** tab, click **Add Container** and pick the template from the **Template** list. The image is `cryd/backup-butler:latest`.

When the container runs, open `http://<your server>:8484/` in your browser.

## First steps

1. Open the web page and choose your language.
2. Create your account. The page asks for a code first: the app writes it to its log at every start. In the **Docker** tab, click the icon of the container and open its log; the bottom line counts. There is only this one account.
3. Set the **backup password**. It encrypts all your backups.
4. Print the **emergency key** or save it in a safe place, not on this server.
5. Create your destinations: for the first one an empty folder, preferably on a different disk than your data. You can add more right away, or later under **Settings**.
6. Choose what is backed up and where it goes: add folders, tick Docker containers and VMs, and tick the destinations for each kind. You can change all of it later on the page **Overview**.
7. Set a schedule for each destination. How many old versions a destination keeps is set later, under **Settings**, **Destinations**, your destination, **How long to keep**.
8. On the page **Overview**, click **Back up now** once. Then open the page **Restore** and bring one file back, to see that it works.

Good to know: a Docker container is stopped while it is backed up and started again afterwards; a VM is shut down and started again. Choose the schedule with that in mind.

**Back up now** backs up everything. The small arrow beside it backs up one kind alone: **Folders only**, **Docker only** or **VMs only**.

The appdata folder itself (`/mnt/user/appdata`, the folder that holds the data of all your containers) is never backed up as a whole: not as a path of a container, and it cannot be added as a folder either. A container's own folder inside it is backed up together with that container.

For every folder, and for every path of a container, you can leave out subfolders you do not need back, such as caches or downloaded artwork: **Leave out folders …**. That saves space and time; after a restore they are missing.

Under Docker and under VMs, **Hide switched-off ones** clears away the containers and VMs you do not back up. What is hidden is no longer counted, and it is back the moment you switch it on.

## Restoring, and the emergency

The page **Restore** has a tab for folders, one for Docker containers and one for VMs. You pick an entry, pick a version and bring files back: **To another folder** or **To the original place**. Before files go back to the original place, the app shows what is already there and asks what should happen to the files that exist. Files that were not in the version stay where they are.

On the Docker tab you can bring several containers back in one go: select them and choose **Restore selected …**. **Docker with appdata** puts the saved data back and, where it is missing, the Unraid template; what lies there today is renamed and stays next to it as a safety copy. **Docker only** puts back nothing but the Unraid templates that are missing. The app never creates a container itself: afterwards you install the containers again in Unraid under **Apps**, **Previous Apps**, where several can be selected and installed in one go.

If the server is lost, the page **Help** (under **Settings**) and the sheet **In an emergency** list the steps. In short:

- **With a new server:** install the app again and connect one of your destinations with the backup password or the emergency key. After each backup the app stores its own settings, encrypted, in every destination, so the new server gets them back from there. Then restore.
- **Without a server:** use the restore program on a PC. Download the ZIP for your system (see [Download the restore program](#download-the-restore-program) below), unpack it and read `Guide.txt` inside. It is best to do this once now and keep the program next to your emergency key, for example on a USB stick.

## Download the restore program

The restore program for the PC reads your backups without the app and without the server. Version 1.4.1, one ZIP of about 90 MB for each system:

- [Windows](https://github.com/cryd-s/backup-butler/releases/download/programm-v1.4.1/Wiederherstellen-1.4.1-windows.zip)
- [Mac with Apple chip](https://github.com/cryd-s/backup-butler/releases/download/programm-v1.4.1/Wiederherstellen-1.4.1-mac-apple.zip)
- [Mac with Intel chip](https://github.com/cryd-s/backup-butler/releases/download/programm-v1.4.1/Wiederherstellen-1.4.1-mac-intel.zip)
- [Linux](https://github.com/cryd-s/backup-butler/releases/download/programm-v1.4.1/Wiederherstellen-1.4.1-linux.zip)

Unpack the ZIP and read `Guide.txt` inside. The files are called “Wiederherstellen”, which is German for “restore”. Every version is on the [Releases](https://github.com/cryd-s/backup-butler/releases) page. The app offers the same downloads on its page **Help**, and in **Settings** where you download the emergency file.

## Home Assistant

If you run Home Assistant, it can show what the app backs up, where it goes, when it last ran and whether everything is fine: as sensors, and as a ready-made card for your dashboard, with a history of the last runs. Home Assistant only reads; it cannot start, change or delete anything in the app.

Everything starts in the app, under **Settings**, **Home Assistant**:

1. **Create connection code.** The code carries the address of the app and a key that only allows reading the status. It is shown once.
2. **Install the integration.** From Home Assistant 2026.11 the button **Open in the Marketplace** takes you there. For older versions the app hands out the integration itself: as one command for the terminal of Home Assistant, or as a ZIP file.
3. **Paste the connection code** when Home Assistant asks for it, then add the card “Backup Butler” to your dashboard.

**Disconnect** in the same place ends the connection at once. The integration and its own guide are in the folder [`homeassistant`](https://github.com/cryd-s/backup-butler/tree/main/homeassistant) of this repository. The notifications the app can send to Home Assistant (under **Settings**, **Notifications**) are separate from this and work without the integration.

## What the container may reach, and why

The app can start and stop your containers and VMs and can read and write all your shares. Anyone who can sign in to the app therefore controls your server. Choose a strong password. Do not expose the app to the internet without HTTPS and a reverse proxy; the app’s Help page says how, under “The app on the internet”.

The container is **not privileged**. It asks for these access points only:

| Access | Why |
|---|---|
| `/mnt` | To read the folders you back up and to write backups and restores to your shares and drives. |
| `/var/run/docker.sock` | To list your containers, stop them while they are backed up and start them again. |
| `/var/run/libvirt` | To list your virtual machines, shut them down while they are backed up and start them again. |
| The templates folder on the flash drive (`/boot/config/plugins/dockerMan/templates-user`) | To back up and restore the settings of your Docker containers. |
| `/boot`, read only | To back up the Unraid flash drive, if you turn that on in the app. Optional: without it everything else works. |
| `/config` | The app's own data (see below). |

## Languages

The app speaks English and German. Before the account exists it takes the language of your browser; you choose the language when you create the account and can change it later under **Settings**. One language is used per server.

## Updating

Update the container like any other in the **Docker** tab. Your data lives in `/config` and stays. Every build is also published under a tag of its own (`sha-…`) next to `latest`, so you can go back to an earlier one.

## Where the data lives

Everything the app stores (the account, the settings, the backup password and the emergency key) is kept in `/config`, by default `/mnt/user/appdata/backup-butler`. The backups themselves are kept in the destinations you choose.

## Reading backups without the app

The easy ways to your files are the page **Restore** and the restore program for the PC. The commands here are for the case that neither works. They use restic, the program the app backs up with. It is inside the container, and you can also install it on any computer (version 0.20.0 or newer, from [its releases page](https://github.com/restic/restic/releases)).

Before you start:

- While you work by hand, set the schedule of that destination to **Manually only** (under **Settings** › **Destinations**) and set it back afterwards, so that no backup starts in the middle. Do not run commands of your own in the half hour after the container was updated or restarted: in that time the app may remove locks at the destination, yours too.
- Restore into a new folder, never over the folder the files came from.
- If restic says `repository is already locked`, the app is cleaning up the destination. Wait until **Cleaning up destination** has gone from the Overview.

Replace the words in `<angle brackets>`, together with the brackets. `<destination folder>` is the folder the backups are in: under **Settings** › **Destinations** it is shown on the card of your destination, right under its name. `Backup-Butler` is the name of the container; if you gave it another name, use yours.

### On the server

Type these in the terminal of your server. restic's own output is in English, and it calls a version a “snapshot”.

List the versions:

```
docker exec Backup-Butler restic -r "<destination folder>" --password-file /config/secrets/backup-password --cache-dir /config/cache snapshots --no-lock
```

Each line is one version of one folder: `Time` says when it was backed up, `Paths` which folder it is, and `ID` is what you put in for `<version>` below.

Find a file by the beginning of its name (keep the star; the search is case-sensitive):

```
docker exec Backup-Butler restic -r "<destination folder>" --password-file /config/secrets/backup-password --cache-dir /config/cache find --no-lock "<beginning of the name>*"
```

Restore a version into a new folder. The files are in it with their whole original path:

```
docker exec Backup-Butler restic -r "<destination folder>" --password-file /config/secrets/backup-password --cache-dir /config/cache restore <version> --target "/mnt/user/<share>/restored"
```

To restore only one subfolder, add `--include "<original path of the subfolder>"` at the end. If restic then reports `Restored 0 files/dirs`, the path is not right: compare it with the column `Paths`.

**With the emergency key** instead of the backup password, replace `--password-file /config/secrets/backup-password` with `--password-file /config/secrets/emergency-key`.

**If the app's data folder is gone too,** these two files no longer exist, and you type the backup password or the emergency key yourself: leave out `--password-file …` and write `docker exec -it` instead of `docker exec`. restic asks for the password and shows nothing while you type. Enter the emergency key exactly as printed, with capital letters and hyphens.

### On another computer

Install restic there. For a USB drive or a share of a NAS, simply connect it to that computer and name its folder:

```
restic -r "<destination folder on this computer>" snapshots --no-lock
restic -r "<destination folder on this computer>" restore <version> --target "<new folder>"
```

For **an SFTP server**, use [rclone](https://rclone.org/downloads/), which you install as well. Create the access once, list the versions, and delete the access again when you are done (`rclone config delete dest`), because rclone keeps the password in a file of its own:

```
rclone config create dest sftp host="<address>" port=<port> user="<user>" pass='<password>' shell_type=unix --obscure
restic -r rclone:dest:<folder on the server> snapshots --no-lock
```

restic can reach **S3 storage** by itself. Give it the access key in the window you work in (on Windows in PowerShell: `$env:AWS_ACCESS_KEY_ID = '<ID>'` and so on), then name the place. `<address>` is the address of the storage without `https://`:

```
export AWS_ACCESS_KEY_ID='<ID>'
export AWS_SECRET_ACCESS_KEY='<secret part>'
export AWS_DEFAULT_REGION='<region>'
restic -r s3:<address>/<bucket>/<folder> snapshots --no-lock
```

For Hetzner's object storage, add `-o s3.bucket-lookup=dns` right after the place.

**OneDrive and Google Drive:** use the restore program. Without it, set up rclone on a PC with a browser (`rclone config`, type `onedrive` or `drive`) and use `restic -r rclone:<name>:<folder> snapshots --no-lock`. For Google Drive you can also download the backup folder in the browser, unpack all parts into one folder and open that folder as above.

The author's tests run this way, with an unmodified restic and the emergency key, against an SFTP server. The commands by hand have not been tried against a commercial S3 provider, OneDrive or Google Drive.

### Containers and VMs by hand

Their versions carry a tag: `kind-docker` or `kind-vm` (a folder has `kind-folder`), so `snapshots --tag kind-vm` lists only the VMs. Next to the data, each version holds a small folder with what the app needs to rebuild the item: for a container `/dev/shm/unraid-backup/container/<name>` (its settings and its template), for a VM `/dev/shm/unraid-backup/vm/<id>` (its definition, its start settings, the TPM state and a file `manifest.json` that says where each file belongs). Restore the disks of a VM with `--sparse`. These small files can hold passwords and keys: delete the restored folder when you are done.

## Building from source

You need Node.js 26.

```
npm ci
npm run typecheck
npm test
npm run build
```

Some tests drive the real restic: they take it from the variable `RESTIC_BIN` or from the `PATH`. `npm run dev` starts the server with example data and the page with Vite. The image is built from the `Dockerfile` (`docker build -t backup-butler .`); the workflows in `.github/workflows` show how. Most comments in the code are in English. Some of them, and the comments in the workflows, are still in German, the app's first language.

## License

MIT, see `LICENSE`. The licenses of restic, rclone, Node.js, the fonts and the npm packages are listed in `THIRD-PARTY-NOTICES.md`.

## Problems and wishes

Problems, questions and wishes go to the issues of this repository: https://github.com/cryd-s/backup-butler/issues

To write a new one, open [a new issue](https://github.com/cryd-s/backup-butler/issues/new/choose) and choose **Problem** or **Wish**. The form asks for what is needed: what you did, what happened, the version of the app (the page **Settings** shows it) and the kind of destination. You can write in English or in German. They are worked through one by one; this is a project of one person, so an answer can take a few days.

Please never post your backup password or your emergency key, and not the emergency file either. Issues are public.

## How this app was made

This app was written with the help of an AI coding assistant (Claude, made by Anthropic). A person decided what it should do and uses it on a real server at home. Every change runs through several thousand automated tests before an image is published. All of the code is here to read.

## Deutsch

Die App spricht auch Deutsch: Sie sichert Ordner, Docker-Container und virtuelle Maschinen deines Servers und holt sie wieder zurück. Beim Anlegen des Kontos wählst du die Sprache, später unter „Einstellungen“.

**Beta:** Die App ist neu und bisher nur auf einem Server zu Hause erprobt. Probier eine Wiederherstellung aus, bevor du dich auf sie verlässt. Probleme und Wünsche meldest du als Issue in diesem Repository (https://github.com/cryd-s/backup-butler/issues), gern auf Deutsch. Schreib dort nie dein Backup-Passwort oder deinen Notfallschlüssel hinein.

**Programm zum Wiederherstellen:** Das Programm für den PC liest deine Backups ohne die App und ohne den Server. Die Downloads für Windows, Mac und Linux stehen oben im Abschnitt „Download the restore program“.

**Home Assistant:** Home Assistant kann zeigen, was wohin gesichert wird, wann zuletzt gesichert wurde und ob alles in Ordnung ist, als Sensoren und als fertige Karte fürs Dashboard. Es liest nur mit. Alles Nötige steht in der App unter „Einstellungen“, „Home Assistant“: Verbindungscode erzeugen, Integration installieren, Code in Home Assistant einfügen. Die deutsche Anleitung der Integration liegt im Ordner [`homeassistant`](https://github.com/cryd-s/backup-butler/tree/main/homeassistant).

**Backups ohne die App lesen:** Die Befehle dafür stehen oben im Abschnitt „Reading backups without the app“. Sie sind in jeder Sprache dieselben.
