// Where the restore program for the PC is downloaded (Etappe 19): the releases of the public project. The app links to
// one released version, by the tag of its release and the names of its files; .github/workflows/program.yml makes both
// (server/src/deploy/program-downloads.test.ts holds the two together). The page asks nothing of the other site by
// itself: these are addresses of links, followed only when someone clicks.

/**
 * The public project, as a reader types it. The one place in the code of the app that names it: the texts
 * (strings.de.ts, strings.en/) name nobody, and the page writes this address itself where it is a link.
 */
export const PROJECT_ADDRESS = 'github.com/cryd-s/backup-butler';

export const PROJECT_URL = `https://${PROJECT_ADDRESS}`;

/** The page with every release of the program, as a reader types it and as a link. */
export const PROGRAM_RELEASES_ADDRESS = `${PROJECT_ADDRESS}/releases`;
export const PROGRAM_RELEASES_URL = `https://${PROGRAM_RELEASES_ADDRESS}`;

/**
 * The released version the downloads lead to. Raised only after that release is public, so a link never leads to
 * nothing; an image built before keeps the version of its build, which still reads every backup.
 */
export const PROGRAM_RELEASE = '1.4.0';

/** The systems a release has a ZIP for, as their file names call them. */
export const PROGRAM_SYSTEMS = ['windows', 'mac-apple', 'mac-intel', 'linux'] as const;

export type ProgramSystem = (typeof PROGRAM_SYSTEMS)[number];

/** The address of the ZIP for one system. */
export function programDownloadUrl(system: ProgramSystem, version: string = PROGRAM_RELEASE): string {
  return `${PROGRAM_RELEASES_URL}/download/programm-v${version}/Wiederherstellen-${version}-${system}.zip`;
}
