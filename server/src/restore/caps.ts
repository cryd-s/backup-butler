/*
 * The caps of restoring, browsing, searching and deleting single states: counts and lengths; the times stand in
 * limits.ts, except the few of reading states that Etappe 13 added at the end of this file.
 */

/** The most entries one folder of a state shows. */
export const BROWSE_ENTRIES_MAX = 20_000;
/** Entries per page of a folder. */
export const BROWSE_PAGE = 500;
/** The most folders of states the cache keeps. */
export const BROWSE_CACHE_FOLDERS = 300;
/** The most entries the cache keeps over all its folders. */
export const BROWSE_CACHE_ENTRIES = 200_000;
/** The most hits a search answers with. */
export const SEARCH_HITS_MAX = 500;
/** A search begins at so many characters. */
export const SEARCH_MIN_CHARS = 3;
/** The longest text of a search. */
export const SEARCH_QUERY_MAX = 200;
/** The most paths one restore takes. */
export const RESTORE_PATHS_MAX = 1000;
/** The most names of files the preview shows. */
export const PREVIEW_NAMES_MAX = 20;
/** The most files with another version a preview keeps under its previewId. */
export const PREVIEW_UPDATED_MAX = 100_000;
/** The most previews kept under a previewId at the same time; the oldest goes first. */
export const PREVIEWS_MAX = 20;
/** The most files with another version all kept previews hold together; the oldest preview goes first. */
export const PREVIEW_ENTRIES_TOTAL_MAX = 2 * PREVIEW_UPDATED_MAX;
/** The most steps for single files a restore could not write; the rest is one step with their number. */
export const RESTORE_FAILED_STEPS_MAX = 20;
/** The most steps for single paths a restore leaves out (link or type on the way); the rest is one step with their number. */
export const RESTORE_SKIPPED_STEPS_MAX = 20;
/** The most states one deletion takes. */
export const DELETE_STATES_MAX = 100;
/** The most names a new folder of a restore tries: the name, then ` 2` up to ` 99`. */
export const NEW_FOLDER_TRIES = 99;
/** The longest path in a state, relative to its folder, in characters. */
export const REL_PATH_MAX = 4096;
/** Ab so vielen Elternordnern vorhandener Einträge holt der Gang die Arten mit einem walkTree statt mit listDir je Ordner. */
export const WALK_PARENTS_MAX = 50;
/** The largest PAX header of one tar entry, in bytes. */
export const TAR_PAX_MAX = 1_048_576;
/** Files up to this size are read whole before they go into a ZIP; above it, this much is the sample that decides packing. */
export const ZIP_BUFFER_MAX = 65_536;
/** The most entries of one ZIP for Windows (Spec E7). */
export const ZIP_ENTRIES_MAX = 2_000_000;
/** The most bytes of one ZIP for Windows' central directory plus the characters of the folded names it holds (Spec E7). */
export const ZIP_DIRECTORY_BYTES_MAX = 268_435_456;
/** The most changes `Geänderte Namen.txt` names one by one. */
export const ZIP_CHANGES_LISTED_MAX = 10_000;
/**
 * A budget on the raw paths and names of the listed changes (UTF-16 units of zipPath + stateName, summed); changes beyond
 * it are only counted. The text of the list can be several times larger, because it writes each control or direction
 * character as <U+XXXX> and adds a fixed frame to each pair; its memory stays bounded all the same.
 */
export const ZIP_CHANGES_LISTED_CHARS_MAX = 8 * 1024 * 1024;

// Etappe 13 „Schneller“: reading states without waiting.

/** How long a read at a target trusts a successful check of it (B1), in ms. */
export const READ_CHECK_FRESH_MS = 60_000;
/** How long the app keeps a list of states (B2), in ms; dropped at once whenever the app changes something. */
export const STATES_LIST_MS = 600_000;
/** Entries of one folder per row of the index of states (B4). */
export const STATE_INDEX_CHUNK = 2_000;
/** The most entries the index holds of one state; a larger state is never walked again (B4). */
export const STATE_INDEX_ENTRIES_MAX = 3_000_000;
/** The most bytes all states of the index hold together; the state used longest ago goes first (B4). */
export const STATE_INDEX_BYTES_MAX = 256 * 1024 * 1024;
/** A walk of a state that did not become complete is tried again only after this many ms (B5). */
export const STATE_INDEX_RETRY_MS = 60_000;
