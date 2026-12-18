// The only place of the versions and checksums of what the ZIPs of the restore program carry (P-b6): the Node runtime,
// restic and rclone for four systems, and the two license texts. program/build/package.ts reads nothing else.
//
// Every checksum below was compared on 2026-12-01 with the publisher's own checksum file, and the signature of that
// file was checked with gpg in a temporary keyring (nothing from a personal keyring):
//
//  * Node 26.14.0: SHASUMS256.txt from https://nodejs.org/dist/v26.14.0/ against SHASUMS256.txt.asc (clear-signed):
//    "Good signature" by EDDSA key 5BE8 A3F6 C8A5 C01D 106C 0AD8 20B1 A390 B168 D356 (Antoine du Hamel), a release key
//    of https://github.com/nodejs/node#release-keys; the signed text is the same as SHASUMS256.txt.
//  * restic 0.20.0: SHA256SUMS of https://github.com/restic/restic/releases/tag/v0.20.0 against SHA256SUMS.asc:
//    "Good signature" by RSA key CF8F 18F2 8445 7597 3F79 D4E1 91A6 868B D3F7 A907 (the release key as in restic's
//    installation docs; the same fingerprint as in the Dockerfile).
//  * rclone 1.76.0: SHA256SUMS of https://downloads.rclone.org/v1.76.0/ (clear-signed): "Good signature" by DSA key
//    FBF7 37EC E9F8 AB18 604B D2AC 9393 5E02 FF3B 54FA (Nick Craig-Wood).
//  * Licenses: restic LICENSE and rclone COPYING of the tags v0.20.0 and v1.76.0 on raw.githubusercontent.com (the
//    digests are those of the files as the tags hold them). Node carries its LICENSE inside its archive.
//
// A new version needs every value again, checked the same way. The release workflow checks the downloads once more.
//
//  * WebView2 SDK 1.0.4370.26 (the newest stable version on 2026-12-04 by
//    https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/index.json): the SHA-512 of the loaded package is the
//    `packageHash` of nuget.org's catalog (6y+vmgBDP/1YeSZiQt9JRSj3w5ffdiL/uu/SwIQ3hSgyvqcnRGunhOvwGGG5WOrDp150G6MP8JjRG8AtW5FZ5w==,
//    published 2026-11-21); the five files the window uses are hashed one by one. The signature inside the package
//    (.signature.p7s) is checked by nobody (no .NET SDK on the machine of the build). program/window/build.ts checks the
//    package and, after unpacking, the five files again.

export const SYSTEM_NAMES = ['win-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64'] as const;
export type SystemName = (typeof SYSTEM_NAMES)[number];

export interface Pin {
  /** The file name of the download. */
  file: string;
  url: string;
  sha256: string;
}

export interface SystemPins {
  /** The part of the name of the ZIP: `Wiederherstellen-<version>-<zipName>.zip`. */
  zipName: string;
  node: Pin;
  restic: Pin;
  rclone: Pin;
}

export const NODE_VERSION = '26.14.0';
export const RESTIC_VERSION = '0.20.0';
export const RCLONE_VERSION = '1.76.0';

const NODE_URL = `https://nodejs.org/dist/v${NODE_VERSION}/`;
const RESTIC_URL = `https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/`;
const RCLONE_URL = `https://downloads.rclone.org/v${RCLONE_VERSION}/`;

function pin(base: string, file: string, sha256: string): Pin {
  return { file, url: `${base}${file}`, sha256 };
}

export const SYSTEMS: Record<SystemName, SystemPins> = {
  'win-x64': {
    zipName: 'windows',
    node: pin(NODE_URL, 'node-v26.14.0-win-x64.zip', '3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c'),
    restic: pin(RESTIC_URL, 'restic_0.20.0_windows_amd64.zip', 'bba9061c3dce081701ab353ec8cb73a78be73b71a538aad560f2d1067602b7fe'),
    rclone: pin(RCLONE_URL, 'rclone-v1.76.0-windows-amd64.zip', '8b4fd2737ade4e70c057ef4a49deb7cffe94b0fb9d7587c189d149823f21a1dc'),
  },
  'darwin-arm64': {
    zipName: 'mac-apple',
    node: pin(NODE_URL, 'node-v26.14.0-darwin-arm64.tar.gz', '1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe'),
    restic: pin(RESTIC_URL, 'restic_0.20.0_darwin_arm64.bz2', '0962c515acd9fb6937a658e9d8505200f72a6a0c6a2d334c0290b8002377dfb7'),
    rclone: pin(RCLONE_URL, 'rclone-v1.76.0-osx-arm64.zip', 'e72dc90b70f4947a7b72b61bde4a4fbba5777b2874fb448951ffdde67ebd0ab7'),
  },
  'darwin-x64': {
    zipName: 'mac-intel',
    node: pin(NODE_URL, 'node-v26.14.0-darwin-x64.tar.gz', 'beb83702da2b17cef03a9b714ece776ccdc4cc424c21d6403e4f5d12d9a74ce8'),
    restic: pin(RESTIC_URL, 'restic_0.20.0_darwin_amd64.bz2', '21f0070ef2bc6f3da2e33c070628e3e026e5237ba5fcddb1f9e0e8cabdd809d5'),
    rclone: pin(RCLONE_URL, 'rclone-v1.76.0-osx-amd64.zip', '4f5835733d52b818340f97b1fc0348a70461534d123363a183ca2b660219595a'),
  },
  'linux-x64': {
    zipName: 'linux',
    node: pin(NODE_URL, 'node-v26.14.0-linux-x64.tar.xz', '9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1'),
    restic: pin(RESTIC_URL, 'restic_0.20.0_linux_amd64.bz2', '0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7'),
    rclone: pin(RCLONE_URL, 'rclone-v1.76.0-linux-amd64.zip', 'b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7'),
  },
};

/** The WebView2 SDK of the window for Windows (program/window/build.ts): the package and the five files it uses. */
export interface WebView2Pin extends Pin {
  version: string;
  /** The size of the package in bytes. */
  bytes: number;
  /** Paths inside the package, with `/`. */
  files: Record<'core' | 'winforms' | 'loader' | 'license' | 'notice', { path: string; sha256: string }>;
}

export const WEBVIEW2: WebView2Pin = {
  version: '1.0.4370.26',
  file: 'microsoft.web.webview2.1.0.4370.26.nupkg',
  url: 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg',
  bytes: 9_829_410,
  sha256: '1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4',
  files: {
    core: { path: 'lib/net462/Microsoft.Web.WebView2.Core.dll', sha256: '43319abb99f77a74cc7e05c987e8e3dc9029bfd95bb2bbb9eef61c4976998313' },
    winforms: { path: 'lib/net462/Microsoft.Web.WebView2.WinForms.dll', sha256: 'ad7fa76950f997368c17e8cc83cbaa2e75f8f9b4e66ad793ced7db82cb66caec' },
    loader: { path: 'runtimes/win-x64/native/WebView2Loader.dll', sha256: '37996d81f0f3a13e93549f74f722fce25d70b00e93e4a470c34b75d7231bfd1d' },
    license: { path: 'LICENSE.txt', sha256: '0af8f1b807512aae39c2ac1aa4d0cae65cabecb6fd554b8439a5162a0d6eca55' },
    notice: { path: 'NOTICE.txt', sha256: '106423785c5b7eba0a8e61d1837f2132e9c828e20ad530f565d981c1df60dd90' },
  },
};

export const LICENSES: { resticLicense: Pin; rcloneCopying: Pin } = {
  resticLicense: {
    file: 'restic-LICENSE.txt',
    url: `https://raw.githubusercontent.com/restic/restic/v${RESTIC_VERSION}/LICENSE`,
    sha256: '6f08a01a9fab5b24e139a09f15cc24a73087c7bc09e3bacf099fdf2d767bf897',
  },
  rcloneCopying: {
    file: 'rclone-COPYING.txt',
    url: `https://raw.githubusercontent.com/rclone/rclone/v${RCLONE_VERSION}/COPYING`,
    sha256: '8cd2e9e750b90a04b7d82dbbca3930c696ae0309d7c10464f90a44f45754cd04',
  },
};
