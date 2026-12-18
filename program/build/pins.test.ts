import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LICENSES, RCLONE_VERSION, RESTIC_VERSION, SYSTEM_NAMES, SYSTEMS, WEBVIEW2 } from './pins.ts';

const DOCKERFILE = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'Dockerfile'), 'utf8');

function arg(name: string): string {
  const match = new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(DOCKERFILE);
  if (match === null) throw new Error(`ARG ${name} missing in the Dockerfile`);
  return match[1]!;
}

describe('the pins', () => {
  it('pins the same restic and rclone as the Dockerfile', () => {
    expect(RESTIC_VERSION).toBe(arg('RESTIC_VERSION'));
    expect(RCLONE_VERSION).toBe(arg('PIN_RCLONE_VERSION'));
    expect(SYSTEMS['linux-x64'].restic.sha256).toBe(arg('RESTIC_SHA256'));
    expect(SYSTEMS['linux-x64'].rclone.sha256).toBe(arg('PIN_RCLONE_SHA256'));
    expect(SYSTEMS['linux-x64'].restic.file).toBe(`restic_${RESTIC_VERSION}_linux_amd64.bz2`);
    expect(SYSTEMS['linux-x64'].rclone.file).toBe(`rclone-v${RCLONE_VERSION}-linux-amd64.zip`);
  });

  it('names an archive and a checksum for each of the four systems', () => {
    expect([...SYSTEM_NAMES]).toEqual(['win-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64']);
    expect(Object.keys(SYSTEMS).sort()).toEqual([...SYSTEM_NAMES].sort());
    expect(SYSTEM_NAMES.map((name) => SYSTEMS[name].zipName)).toEqual(['windows', 'mac-apple', 'mac-intel', 'linux']);
    const archives = SYSTEM_NAMES.flatMap((name) => [SYSTEMS[name].node, SYSTEMS[name].restic, SYSTEMS[name].rclone]);
    for (const item of archives) {
      expect(item.file).not.toBe('');
      expect(item.url.endsWith(`/${item.file}`)).toBe(true);
      expect(item.url).toMatch(/^https:\/\/(nodejs\.org\/dist\/v26\.14\.0\/|github\.com\/restic\/restic\/releases\/download\/v0\.20\.0\/|downloads\.rclone\.org\/v1\.76\.0\/)/);
    }
    const all = [...archives, LICENSES.resticLicense, LICENSES.rcloneCopying];
    for (const item of all) expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(all.map((item) => item.sha256)).size).toBe(all.length);
    expect(SYSTEMS['win-x64'].node.file).toBe('node-v26.14.0-win-x64.zip');
    expect(SYSTEMS['darwin-arm64'].rclone.file).toBe('rclone-v1.76.0-osx-arm64.zip');
    expect(SYSTEMS['darwin-x64'].restic.file).toBe('restic_0.20.0_darwin_amd64.bz2');
  });

  it('WEBVIEW2 pins 1.0.4370.26, the package with its size and the five files', () => {
    // The values of the design (B8), checked against the catalog of nuget.org on 2026-12-04.
    expect(WEBVIEW2.version).toBe('1.0.4370.26');
    expect(WEBVIEW2.file).toBe('microsoft.web.webview2.1.0.4370.26.nupkg');
    expect(WEBVIEW2.url).toBe('https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg');
    expect(WEBVIEW2.bytes).toBe(9_829_410);
    expect(WEBVIEW2.sha256).toBe('1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4');
    expect(WEBVIEW2.files).toEqual({
      core: { path: 'lib/net462/Microsoft.Web.WebView2.Core.dll', sha256: '43319abb99f77a74cc7e05c987e8e3dc9029bfd95bb2bbb9eef61c4976998313' },
      winforms: { path: 'lib/net462/Microsoft.Web.WebView2.WinForms.dll', sha256: 'ad7fa76950f997368c17e8cc83cbaa2e75f8f9b4e66ad793ced7db82cb66caec' },
      loader: { path: 'runtimes/win-x64/native/WebView2Loader.dll', sha256: '37996d81f0f3a13e93549f74f722fce25d70b00e93e4a470c34b75d7231bfd1d' },
      license: { path: 'LICENSE.txt', sha256: '0af8f1b807512aae39c2ac1aa4d0cae65cabecb6fd554b8439a5162a0d6eca55' },
      notice: { path: 'NOTICE.txt', sha256: '106423785c5b7eba0a8e61d1837f2132e9c828e20ad530f565d981c1df60dd90' },
    });
    // Five different files, none the same as any other pin.
    const all = [WEBVIEW2.sha256, ...Object.values(WEBVIEW2.files).map((file) => file.sha256),
      ...SYSTEM_NAMES.flatMap((name) => [SYSTEMS[name].node.sha256, SYSTEMS[name].restic.sha256, SYSTEMS[name].rclone.sha256])];
    for (const sha of all) expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(all).size).toBe(all.length);
  });
});
