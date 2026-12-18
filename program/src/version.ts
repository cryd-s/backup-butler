// The version of the program: set by the build (vite.config.ts, from UB_PROGRAM_VERSION); started from the sources,
// '0.0.0-dev'.

declare const __PROGRAM_VERSION__: string | undefined;

export const PROGRAM_VERSION: string = typeof __PROGRAM_VERSION__ === 'string' ? __PROGRAM_VERSION__ : '0.0.0-dev';
