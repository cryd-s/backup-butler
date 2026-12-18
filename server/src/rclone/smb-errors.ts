// How rclone's smb (and restic, which repeats rclone's line) says why it could not reach a NAS or PC in the home network
// (Ziele außerhalb, Teil 4, Design 3, „Fehler"). Read only to choose one of the app's codes: the text itself is never
// stored, answered or logged, since it names the device, the share and the user.
//
// The phrases are rclone 1.76.0's as the first probe of the slice saw them against the Samba container of CI
// (3.12.2026; rclone gives them for Windows' NT status codes) and as probe P2 saw them under Windows:
// - a wrong password and an unknown user alike (STATUS_LOGON_FAILURE): "couldn't connect SMB: response error: The
//   attempted logon is invalid. This is either due to a bad username or authentication information.";
// - a share that is not there (STATUS_BAD_NETWORK_NAME): "couldn't initialize SMB: response error: {Network Name Not
//   Found} The specified share name cannot be found on the remote server.";
// - writing refused (STATUS_ACCESS_DENIED), which rclone gives as Go's "permission denied": "mkdir <folder>: permission
//   denied" in a read-only share or a folder of another user, and "couldn't initialize SMB: permission denied" for a
//   share that does not admit the user at all (no NT status text, as the design expected, but Go's words);
// - no answer: "dial tcp …: connect: connection refused", "dial tcp: lookup <name> …: no such host", Windows'
//   "connectex: … verweigerte" (P2), and "i/o timeout".
// Etappe 10 (a share without login, the user `guest` with no password): the probe of 12.12.2026 saw the same texts for a
// guest. Two more are read from rclone.exe 1.76.0 and were never seen at a device (design SD6), both a refused login: a
// device that wants signing, which a guest cannot do ("guest account doesn't support signing"), and a guest account
// that is switched off ("The referenced account is currently disabled and may not be logged on to.").

export type SmbRefusal = 'nas_logon_refused' | 'nas_share_missing' | 'nas_not_writable' | 'nas_unreachable';

/** In the order they are read: the first phrase found in the text gives its code. */
export const SMB_PHRASES: readonly { phrase: string; code: SmbRefusal }[] = [
  { phrase: 'The attempted logon is invalid', code: 'nas_logon_refused' },
  { phrase: 'The specified share name cannot be found', code: 'nas_share_missing' },
  { phrase: '{Network Name Not Found}', code: 'nas_share_missing' },
  { phrase: 'guest account doesn\'t support signing', code: 'nas_logon_refused' },
  { phrase: 'The referenced account is currently disabled', code: 'nas_logon_refused' },
  { phrase: 'permission denied', code: 'nas_not_writable' },
  { phrase: 'dial tcp', code: 'nas_unreachable' },
  { phrase: 'lookup ', code: 'nas_unreachable' },
  { phrase: 'no such host', code: 'nas_unreachable' },
  { phrase: 'i/o timeout', code: 'nas_unreachable' },
  { phrase: 'connection refused', code: 'nas_unreachable' },
  { phrase: 'verweigerte', code: 'nas_unreachable' },
];

/** The code of the first phrase in `detail` (rclone's or restic's last lines); null for any other text. */
export function smbRefusalOf(detail: string): SmbRefusal | null {
  if (typeof detail !== 'string') return null;
  for (const { phrase, code } of SMB_PHRASES) if (detail.includes(phrase)) return code;
  return null;
}
