/**
 * Spreads a whole address of a Windows share (`\\nas\backup\folder`, `//nas/backup`, `smb://nas/backup`) over the
 * fields of the NAS form: the device, the share and, if there is one, the folder in it. `null` when the text is only
 * a device (or nothing): there is nothing to spread. The server stays strict; only the form is generous.
 */
export function splitNasAddress(raw: string): { host: string; share: string; path: string | null } | null {
  const trimmed = raw.trim().replace(/^(?:smb:\/\/|\\\\|\/\/)/i, '');
  const parts = trimmed.replaceAll('\\', '/').split('/').filter((part) => part !== '');
  const [host, share, ...rest] = parts;
  if (host === undefined || share === undefined) return null;
  return { host, share, path: rest.length > 0 ? rest.join('/') : null };
}
