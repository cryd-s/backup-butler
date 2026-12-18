import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The nine steps of the emergency stand in the app (EMERGENCY_STEPS, shown on the page „Hilfe“ and on the sheet „Im
// Notfall“) and in the guide of the program, once per language: web/src/strings.de.ts and Anleitung.txt in German,
// web/src/strings.en/base.ts and Guide.txt in English. This test keeps each pair equal. The third place, README.md
// (section 20), is private and lives in help-sync-readme.test.ts.

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const STRINGS_DE = path.join(ROOT, 'web', 'src', 'strings.de.ts');
const BASE_EN = path.join(ROOT, 'web', 'src', 'strings.en', 'base.ts');
const PROGRAM_EN = path.join(ROOT, 'web', 'src', 'strings.en', 'program.ts');

/** The steps of EMERGENCY_STEPS as the app shows them (the \u escapes of the file as characters). */
function stepsOf(file: string, declaration: RegExp): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const match = text.match(declaration);
  expect(match).not.toBeNull();
  return [...match![1]!.matchAll(/^ {2}'(.*)',\r?$/gm)].map((line) => line[1]!.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
}

function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Each step of the app, numbered, stands in the guide word for word (line breaks and spaces aside). */
function expectSteps(steps: string[], guideFile: string): void {
  expect(steps).toHaveLength(9);
  const guide = squash(fs.readFileSync(path.join(import.meta.dirname, guideFile), 'utf8'));
  for (const [index, step] of steps.entries()) {
    expect(guide, `step ${index + 1}`).toContain(squash(`${index + 1}. ${step}`));
  }
}

describe('the emergency in the app and in the guide', () => {
  it('the steps of the emergency in t.help and in Anleitung.txt share their key sentences', () => {
    expectSteps(stepsOf(STRINGS_DE, /const EMERGENCY_STEPS: string\[\] = \[\r?\n([\s\S]*?)\r?\n\];/), 'Anleitung.txt');
    // The page and the sheet read the same list, so no step can differ between them.
    const text = fs.readFileSync(STRINGS_DE, 'utf8');
    expect(text).toContain('...EMERGENCY_STEPS.map(');
    expect(text).toContain('steps: EMERGENCY_STEPS,');
  });

  it('the nine steps of the emergency in the English texts and in Guide.txt are the same, word for word', () => {
    expectSteps(stepsOf(BASE_EN, /export const EMERGENCY_STEPS: string\[\] = \[\r?\n([\s\S]*?)\r?\n\];/), 'Guide.txt');
    // The English page and the sheet read the same list too.
    const text = fs.readFileSync(PROGRAM_EN, 'utf8');
    expect(text).toContain('...EMERGENCY_STEPS.map(');
    expect(text).toContain('steps: EMERGENCY_STEPS,');
  });
});
