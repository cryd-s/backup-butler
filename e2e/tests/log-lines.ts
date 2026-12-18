// Regular expressions the click-throughs match against lines of the log, kept here so that a unit test of the page
// (web/src/format.test.ts) checks them against the line the page builds. A regular expression is matched against the
// raw text, so a space that format.ts writes as a protected space (U+00A0: between number and unit in formatBytes,
// formatDuration and formatMbit) needs `\s` there, not a plain space; only the paid run at GitHub would see it otherwise.

/** targets.spec.ts, part 2, step 4: the backup of „Dokumente" to „SFTP" with an upload limit of 8 Mbit/s. */
export const SFTP_BACKED_UP_WITH_LIMIT = /^Dokumente → SFTP: .+ neu gesichert, .+ \(höchstens 8\sMbit\/s\)$/;
