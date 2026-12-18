// Test support only (left out of the build): the Docker of the runner that job `test` in .github/workflows/ci.yml
// prepares with ci/docker-test.sh. Elsewhere there is none, and the tests against it are skipped; in CI they never
// are. The app never creates containers; the tests do, with the docker command line, and remove them afterwards.

import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';

export interface TestDocker {
  image: string;
  /** docker run -d --name <prefix-name> …; gives the id. */
  run(name: string, args: readonly string[], command?: readonly string[]): Promise<string>;
  /** docker <args>; for pause, rename, rm, inspect. */
  docker(args: readonly string[]): Promise<string>;
  /** A throw-away container (root) removes the files in the test folder, then the folder. */
  cleanDir(dir: string): Promise<void>;
  /** docker rm -f of all containers of this test. */
  removeAll(): Promise<void>;
  socketPath: string;
}

function docker(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', [...args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`docker ${args[0] ?? ''} failed: ${stderr.trim() || err.message}`));
      else resolve(stdout.trim());
    });
  });
}

/**
 * The Docker of the tests (UB_TEST_DOCKER=1, UB_TEST_DOCKER_IMAGE); null when UB_TEST_DOCKER is not set.
 * With CI=true it throws instead, so that CI never skips these tests without a word.
 */
export function testDocker(prefix: string): TestDocker | null {
  const on = process.env.UB_TEST_DOCKER ?? '';
  const image = process.env.UB_TEST_DOCKER_IMAGE ?? '';
  if (on === '') {
    if (process.env.CI === 'true') {
      throw new Error('CI ohne Docker für die Tests: UB_TEST_DOCKER fehlt (Schritt „bash ci/docker-test.sh“ im Job test von .github/workflows/ci.yml).');
    }
    return null;
  }
  if (image === '') throw new Error('UB_TEST_DOCKER_IMAGE fehlt (ci/docker-test.sh setzt es).');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(prefix)) throw new Error(`Ungültiger Namensanfang für Test-Container: ${JSON.stringify(prefix)}`);
  const names = new Set<string>();

  return {
    image,
    socketPath: '/var/run/docker.sock',
    docker,
    async run(name, args, command = []) {
      const full = `${prefix}-${name}`;
      names.add(full);
      return docker(['run', '-d', '--name', full, ...args, image, ...command]);
    },
    async cleanDir(dir) {
      await docker(['run', '--rm', '-v', `${dir}:/work`, image, 'sh', '-c', 'rm -rf /work/* /work/.[!.]* /work/..?*']);
      rmSync(dir, { recursive: true, force: true });
    },
    async removeAll() {
      const all = [...names];
      names.clear();
      if (all.length > 0) await docker(['rm', '-f', ...all]).catch(() => undefined);
    },
  };
}
