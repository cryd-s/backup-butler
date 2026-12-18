import { describe, expect, it } from 'vitest';
import { isHostAllowed, isOriginAllowed } from './host-check.ts';

describe('isHostAllowed', () => {
  const opts = { hostName: 'homeserver', allowedHosts: ['backup.example.org'] };

  it.each([
    '192.168.1.10:8484', '192.168.1.10', '[fe80::1]:8484', '[::1]', 'localhost:8484',
    'Homeserver:8484', 'homeserver.local', 'HOMESERVER.LOCAL.', 'backup.example.org', 'Backup.Example.Org:443',
  ])('allows %s', (host) => { expect(isHostAllowed(host, opts)).toBe(true); });

  it.each([
    undefined, '', 'evil.example', '192.168.1.10.evil.example', 'homeserver.evil.example',
    'homeserver.local.evil.example', 'xhomeserver', '[fe80::1%eth0]', 'backup.example.org.evil.example', ':8484',
  ])('refuses %j', (host) => { expect(isHostAllowed(host, opts)).toBe(false); });

  it('refuses the server name when Unraid did not pass one', () => {
    expect(isHostAllowed('homeserver', { hostName: null, allowedHosts: [] })).toBe(false);
  });

  it.each([
    '127.0.0.1:8499', '127.0.0.1', '[::ffff:192.168.1.10]:8484', 'localhost', 'LOCALHOST', 'localhost.',
    'homeserver', 'homeserver.:8484', 'homeserver.local:8484', 'backup.example.org.',
  ])('also allows %s', (host) => { expect(isHostAllowed(host, opts)).toBe(true); });

  it.each([
    // Other spellings of an address are names, and no name of the server.
    '127.1', '0x7f.0.0.1', '2130706433', '0177.0.0.1', '192.168.01.10',
    // IPv6 needs its brackets; a zone, also an encoded one, is refused.
    'fe80::1', '::1', '[fe80::1%25eth0]', '[::1', '[1.2.3.4]', '[::1].',
    // Userinfo, a path, whitespace, a second port, an empty or odd port.
    'user@homeserver', 'user@192.168.1.10', 'homeserver@evil.example', 'homeserver/x', '192.168.1.10/x', '[::1]/x',
    'homeserver 8484', ' homeserver', 'homeserver ', 'home server', 'homeserver\t',
    'homeserver:8484:8484', '192.168.1.10:8484:8484', '[::1]:8484:8484', 'homeserver:', 'homeserver:abc',
    // Close to an allowed name, but not it.
    'localhost.evil.example', 'evil.localhost', '.local', 'homeserver..', 'homeserver.lan', '.', '..',
  ])('also refuses %j', (host) => { expect(isHostAllowed(host, opts)).toBe(false); });

  it('allows neither the name nor its .local form when Unraid did not pass one', () => {
    for (const host of ['homeserver.local', 'null.local', 'null', '.local']) {
      expect(isHostAllowed(host, { hostName: null, allowedHosts: [] }), host).toBe(false);
    }
  });

  it('still allows addresses and localhost without any name', () => {
    for (const host of ['192.168.1.10:8484', '[::1]:8484', 'localhost:8484']) {
      expect(isHostAllowed(host, { hostName: null, allowedHosts: [] }), host).toBe(true);
    }
  });
});

describe('isOriginAllowed', () => {
  const opts = { hostName: 'homeserver', allowedHosts: ['backup.example.org'] };

  it.each([
    'http://192.168.1.10:8484', 'https://backup.example.org', 'http://localhost:5173', 'http://[::1]:8484',
    'http://127.0.0.1:8499', 'http://homeserver:8484', 'https://homeserver.local', 'http://backup.example.org:8080',
  ])('allows %s', (origin) => { expect(isOriginAllowed(origin, opts)).toBe(true); });

  it.each([
    '', 'null', 'garbage', 'http://evil.example:8484', 'http://192.168.1.10.evil.example', 'https://homeserver.local.evil.example',
    // Not the serialized origin a browser sends: a path, a query, userinfo,
    // the default port, capitals, another spelling of an address.
    'http://192.168.1.10:8484/', 'http://192.168.1.10:8484/x', 'http://192.168.1.10:8484?x', 'http://user@192.168.1.10:8484',
    'http://192.168.1.10:80', 'HTTP://192.168.1.10:8484', 'http://LOCALHOST:5173', 'http://127.1:8484', 'http://2130706433',
    ' http://192.168.1.10:8484', 'http://192.168.1.10:8484 ',
    // Two values, as Node joins a repeated header.
    'http://192.168.1.10:8484, http://192.168.1.10:8484', 'http://192.168.1.10:8484 http://evil.example',
    // No host, or no origin at all.
    'file:///etc/passwd', 'data:text/html,x', '192.168.1.10:8484', '//192.168.1.10:8484', 'http://[fe80::1%25eth0]:8484',
  ])('refuses %j', (origin) => { expect(isOriginAllowed(origin, opts)).toBe(false); });
});
