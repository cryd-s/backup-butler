// A stand-in for virsh in the tests of vm/engine.ts (design 12): started as `node test-virsh.mjs <argv of virsh>`.
//
// UB_VIRSH_SCRIPT names a JSON file `{ "<arguments joined by spaces, without -c <uri> and -q>": answer }`, an answer
// being `{ "out": "...", "err": "...", "code": 0, "sleepMs": 0, "writeLast": "..." }` (all optional): it sleeps
// sleepMs, writes writeLast into the file its last argument names (like vol-download), then out to stdout, err to
// stderr, and ends with code. Without a key of its own a call takes the key of its first word (the command, for
// calls with a random pool name), then the key "*"; without any an unknown call ends with code 1 and an error line.
//
// UB_VIRSH_LOG names a file that gets one JSON line per call, before the answer: every argument, LC_ALL, LANGUAGE,
// and for each argument that names an existing file its mode (octal) and content, so a test sees what virsh read.
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);

const rest = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '-c') { i += 1; continue; }
  if (argv[i] === '-q') continue;
  rest.push(argv[i]);
}
const key = rest.join(' ');

const files = {};
for (const arg of argv) {
  if (!path.isAbsolute(arg)) continue;
  try {
    const stat = fs.statSync(arg);
    if (stat.isFile()) files[arg] = { mode: (stat.mode & 0o777).toString(8), content: fs.readFileSync(arg, 'utf8') };
  } catch { /* not a file */ }
}

const log = process.env.UB_VIRSH_LOG;
if (log) {
  const line = { args: argv, lcAll: process.env.LC_ALL ?? null, language: process.env.LANGUAGE ?? null, files };
  fs.appendFileSync(log, `${JSON.stringify(line)}\n`);
}

const scriptFile = process.env.UB_VIRSH_SCRIPT;
const script = scriptFile ? JSON.parse(fs.readFileSync(scriptFile, 'utf8')) : {};
const answer = Object.hasOwn(script, key) ? script[key] : Object.hasOwn(script, rest[0] ?? '') ? script[rest[0]] : script['*'];

if (answer === undefined) {
  process.stderr.write(`error: the stand-in has no answer for this call\n`);
  process.exit(1);
}

if (answer.sleepMs) await new Promise((resolve) => setTimeout(resolve, answer.sleepMs));
if (answer.writeLast !== undefined) fs.writeFileSync(argv[argv.length - 1], answer.writeLast);
if (answer.out) process.stdout.write(answer.out);
if (answer.err) process.stderr.write(answer.err);
process.exitCode = answer.code ?? 0;
