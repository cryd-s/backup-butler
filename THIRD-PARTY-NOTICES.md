# Third-party notices

Backup Butler is licensed under the MIT license (see `LICENSE`). The container image and the restore program for the PC
bring parts of other projects. Their licenses stay with them:

| Part | Version | License | Where the text is |
|---|---|---|---|
| [restic](https://github.com/restic/restic) | 0.20.0 (pinned in the `Dockerfile`) | BSD-2-Clause | `licenses/restic-LICENSE.txt` |
| [rclone](https://github.com/rclone/rclone) | 1.76.0 (pinned in the `Dockerfile`) | MIT | `licenses/rclone-COPYING.txt` |
| [Node.js](https://nodejs.org/) | 26 (base image `node:26-trixie-slim`) | MIT and the licenses of its bundled parts | the license file of the Node.js release; the ZIP of the restore program carries it as `LICENSES.txt` |
| Red Hat Text (`@fontsource/red-hat-text`) | see `web/package.json` | SIL Open Font License 1.1 | `/app/LIZENZEN/red-hat-text-OFL.txt` in the image |
| Sora (`@fontsource/sora`) | see `web/package.json` | SIL Open Font License 1.1 | `/app/LIZENZEN/sora-OFL.txt` in the image |

The packages from npm that the web page uses are listed with their licenses in `licenses.txt`, which the build of the
web page writes next to the page (`/licenses.txt` in the running app).
