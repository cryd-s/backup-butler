import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The three scripts the owner double-clicks (P-b6). Their text is fixed; this test pins it byte for byte.

const DIR = import.meta.dirname;

const CMD = ['@echo off', 'title Backup - Wiederherstellen', 'set UV_THREADPOOL_SIZE=16', '"%~dp0programm\\node.exe" "%~dp0programm\\program.mjs"', 'if errorlevel 1 pause', ''].join('\r\n');
const COMMAND = ['#!/bin/sh', 'cd "$(dirname "$0")/programm" || exit 1', 'xattr -d com.apple.quarantine node restic rclone 2>/dev/null', 'UV_THREADPOOL_SIZE=16 exec ./node ./program.mjs', ''].join('\n');
const SH = ['#!/bin/sh', 'cd "$(dirname "$0")/programm" || exit 1', 'UV_THREADPOOL_SIZE=16 exec ./node ./program.mjs', ''].join('\n');

function bytes(name: string): Buffer {
  return fs.readFileSync(path.join(DIR, name));
}

describe('the launch scripts', () => {
  it('writes launchers that start node with program.mjs from their own folder', () => {
    expect(bytes('Wiederherstellen.cmd').toString('latin1')).toBe(CMD);
    expect(bytes('Wiederherstellen.command').toString('latin1')).toBe(COMMAND);
    expect(bytes('wiederherstellen.sh').toString('latin1')).toBe(SH);

    // .cmd: CRLF on every line and no bare LF; the other two: LF only.
    expect(bytes('Wiederherstellen.cmd').toString('latin1').split('\n').slice(0, -1).every((line) => line.endsWith('\r'))).toBe(true);
    for (const name of ['Wiederherstellen.command', 'wiederherstellen.sh']) expect(bytes(name).includes(13)).toBe(false);

    for (const name of ['Wiederherstellen.cmd', 'Wiederherstellen.command', 'wiederherstellen.sh']) {
      const buffer = bytes(name);
      // Plain ASCII, no byte order mark, nothing personal.
      expect([...buffer].every((byte) => byte < 0x80)).toBe(true);
      // Every program is started by a path of the ZIP's own folder: no bare node, restic or rclone, no PATH lookup.
      const text = buffer.toString('latin1');
      expect(text).not.toMatch(/\bwhere\b|\bwhich\b|\bcommand -v\b/);
      expect(text).not.toMatch(/[A-Za-z]:\\|\/Users\/|\/home\//);
    }
    expect(bytes('Wiederherstellen.cmd').toString('latin1')).toContain('%~dp0programm\\node.exe');
    // Sixteen pool threads for file accesses (the shared fileCall guard assumes them; four hanging calls would block
    // every other). libuv reads the variable when the pool starts, so the scripts set it before node runs.
    expect(bytes('Wiederherstellen.cmd').toString('latin1')).toContain('\r\nset UV_THREADPOOL_SIZE=16\r\n"%~dp0programm\\node.exe"');
    for (const name of ['Wiederherstellen.command', 'wiederherstellen.sh']) {
      expect(bytes(name).toString('latin1')).toContain('\nUV_THREADPOOL_SIZE=16 exec ./node ./program.mjs\n');
    }
  });

  it('is committed with the line endings the scripts need', () => {
    const repo = path.resolve(DIR, '..', '..');
    let listing: string;
    try {
      listing = execFileSync('git', ['ls-files', '--eol', '--', 'program/launchers'], { cwd: repo, encoding: 'utf8', timeout: 10_000 });
    } catch {
      return; // no git next to the sources (a ZIP of the sources): nothing to look at
    }
    if (listing.trim() === '') return; // not committed yet
    const line = (name: string): string => listing.split('\n').find((entry) => entry.trimEnd().endsWith(`program/launchers/${name}`)) ?? '';
    expect(line('Wiederherstellen.cmd')).toMatch(/^i\/lf\s+w\/crlf\s+attr\/text eol=crlf\s/);
    expect(line('Wiederherstellen.command')).toMatch(/^i\/lf\s+w\/lf\s+attr\/text eol=lf\s/);
    expect(line('wiederherstellen.sh')).toMatch(/^i\/lf\s+w\/lf\s+attr\/text eol=lf\s/);
  });
});
