import { describe, expect, it } from 'vitest';
import { smbRefusalOf } from './smb-errors.ts';

// The texts rclone 1.76.0 (and restic 0.20.0, which repeats rclone's line) printed against the Samba container of CI
// in the first probe of the slice (3.12.2026), word for word apart from the time, and the ones probe P2 saw under
// Windows. Each gives its code; anything else gives null (the caller calls it nas_unreachable and logs the kind).

const SEEN: readonly [string, string][] = [
  // Wrong password, and a user the device does not know.
  [
    '2026/12/03 13:22:53 CRITICAL: Failed to create file system for "ziel:backup/unraid-backup": couldn\'t connect SMB: response error: The attempted logon is invalid. This is either due to a bad username or authentication information.',
    'nas_logon_refused',
  ],
  [
    '2026/12/03 13:22:58 NOTICE: Failed to about: about call failed: couldn\'t connect SMB: response error: The attempted logon is invalid. This is either due to a bad username or authentication information.',
    'nas_logon_refused',
  ],
  [
    'rclone: 2026/12/03 13:23:03 CRITICAL: Failed to create file system for "ziel:backup/unraid-backup": couldn\'t connect SMB: response error: The attempted logon is invalid. This is either due to a bad username or authentication information.\nFatal: unable to open repository at rclone:ziel:backup/unraid-backup: error talking HTTP to rclone: exit status 1',
    'nas_logon_refused',
  ],
  // A share that is not there.
  [
    '2026/12/03 13:24:29 CRITICAL: Failed to create file system for "ziel:gibtsnicht/unraid-backup": couldn\'t initialize SMB: response error: {Network Name Not Found} The specified share name cannot be found on the remote server.',
    'nas_share_missing',
  ],
  [
    '2026/12/03 13:24:38 NOTICE: Failed to about: about call failed: couldn\'t initialize SMB: response error: {Network Name Not Found} The specified share name cannot be found on the remote server.',
    'nas_share_missing',
  ],
  // A share that is read only, a folder of another user, and a share that does not admit the user.
  ['2026/12/03 13:24:52 NOTICE: Failed to mkdir: mkdir unraid-backup: permission denied', 'nas_not_writable'],
  ['2026/12/03 13:25:20 NOTICE: Failed to mkdir: mkdir fremd\\unraid-backup: permission denied', 'nas_not_writable'],
  [
    'rclone: 2026/12/03 13:24:52 ERROR : Create repo failed to Mkdir: mkdir unraid-backup: permission denied\nFatal: Fatal: create repository at rclone:ziel:nurlesen/unraid-backup failed: unexpected HTTP response (500): 500 Internal Server Error',
    'nas_not_writable',
  ],
  ['2026/12/03 13:25:06 CRITICAL: Failed to create file system for "ziel:backup/unraid-backup": couldn\'t initialize SMB: permission denied', 'nas_not_writable'],
  // No answer: a closed port, a name that resolves to nothing, Windows refusing (P2), a time-out.
  ['2026/12/03 13:23:21 CRITICAL: Failed to create file system for "ziel:backup/unraid-backup": couldn\'t connect SMB: dial tcp 127.0.0.1:1446: connect: connection refused', 'nas_unreachable'],
  ['2026/12/03 13:23:35 CRITICAL: Failed to create file system for "ziel:backup/unraid-backup": couldn\'t connect SMB: dial tcp: lookup gibtsnicht.invalid on 127.0.0.53:53: no such host', 'nas_unreachable'],
  ['couldn\'t connect SMB: dial tcp 127.0.0.1:1446: connectex: Es konnte keine Verbindung hergestellt werden, da der Zielcomputer die Verbindung verweigerte.', 'nas_unreachable'],
  ['couldn\'t connect SMB: dial tcp 10.255.255.1:445: i/o timeout', 'nas_unreachable'],
];

describe('smbRefusalOf', () => {
  it.each(SEEN)('reads %j as %s', (detail, code) => {
    expect(smbRefusalOf(detail)).toBe(code);
  });

  it('gives null for any other text, and for nothing', () => {
    for (const detail of ['', 'Fatal: unable to open config file: unexpected end of JSON input', 'NOTICE: something new', 'exit status 1']) {
      expect(smbRefusalOf(detail)).toBeNull();
    }
  });

  it('reads the refused login before anything else in the same text', () => {
    expect(smbRefusalOf('dial tcp …\nThe attempted logon is invalid. This is either due to a bad username or authentication information.')).toBe('nas_logon_refused');
  });
});

// Etappe 10: the lines the probe of 12.12.2026 (run 49041587120) saw for the user `guest` with no pass line, as the
// design's table („Technik" 0) gives them; the caller of a guest turns the logon and the writing code into its own.
const SEEN_AS_GUEST: readonly [string, string][] = [
  // Guests may only read the share.
  ['mkdir unraid-backup: permission denied', 'nas_not_writable'],
  ['rclone: … Create repo failed to Mkdir: mkdir repo: permission denied', 'nas_not_writable'],
  // A share that admits no guest (valid users), also over restic.
  ['couldn\'t initialize SMB: permission denied', 'nas_not_writable'],
  // A share that is not there.
  ['{Network Name Not Found} The specified share name cannot be found on the remote server.', 'nas_share_missing'],
  // A device that lets no guest in (map to guest = never), also over restic.
  ['couldn\'t connect SMB: response error: The attempted logon is invalid. …', 'nas_logon_refused'],
];

describe('smbRefusalOf for a share without login (Etappe 10)', () => {
  it.each(SEEN_AS_GUEST)('reads %j as %s', (detail, code) => {
    expect(smbRefusalOf(detail)).toBe(code);
  });

  // Read from rclone.exe 1.76.0, not seen at a device (design, „Technik" 0, SD6): both a refused login.
  it('reads a guest refused for signing and a disabled account as a refused login', () => {
    expect(smbRefusalOf('couldn\'t connect SMB: guest account doesn\'t support signing')).toBe('nas_logon_refused');
    expect(smbRefusalOf('couldn\'t connect SMB: response error: The referenced account is currently disabled and may not be logged on to.')).toBe('nas_logon_refused');
  });

  it('reads the two before permission denied in the same text', () => {
    expect(smbRefusalOf('permission denied\nguest account doesn\'t support signing')).toBe('nas_logon_refused');
    expect(smbRefusalOf('permission denied\nThe referenced account is currently disabled and may not be logged on to.')).toBe('nas_logon_refused');
  });
});
