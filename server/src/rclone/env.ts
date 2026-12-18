// The environment of every rclone process and of every restic process whose target lies over rclone. rclone takes a
// default for each of its flags from RCLONE_<FLAG> (RCLONE_VERSION=1.76.0 makes every call fail, as --version) and a
// whole target from RCLONE_CONFIG_<TARGET>_<KEY>: whatever the container was given must not change what rclone does
// or where it writes. Nor where it connects: a proxy (HTTPS_PROXY) and a certificate to trust (RCLONE_CA_CERT) come
// only from a test, never from the container (Spec G20). A pure function: it starts nothing.

export const RCLONE_OWN_VARIABLES = ['RCLONE_CONFIG', 'RCLONE_CACHE_DIR', 'RCLONE_CA_CERT', 'HTTPS_PROXY'] as const;

type Own = (typeof RCLONE_OWN_VARIABLES)[number];

/** Whether `key` of the given environment stays out: any RCLONE_* and the proxy, in any letter case. */
function inheritedOwn(key: string): boolean {
  // In any letter case: on Windows the names of the environment know none, and Go reads https_proxy as well.
  const upper = key.toUpperCase();
  return upper.startsWith('RCLONE_') || upper === 'HTTPS_PROXY';
}

/** `base` without any variable RCLONE_* or HTTPS_PROXY, then `own`; a key in `own` outside RCLONE_OWN_VARIABLES: TypeError. */
export function rcloneEnv(base: Readonly<Record<string, string>>, own: Readonly<Partial<Record<Own, string>>>): Record<string, string> {
  for (const key of Object.keys(own)) {
    if (!(RCLONE_OWN_VARIABLES as readonly string[]).includes(key)) {
      throw new TypeError(`rclone: the app sets no variable ${JSON.stringify(key)}`);
    }
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!inheritedOwn(key)) env[key] = value;
  }
  for (const key of RCLONE_OWN_VARIABLES) {
    const value = own[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}
