/**
 * Copies a text to the clipboard and tells whether that worked.
 *
 * The app is usually opened over plain HTTP in the home network (`http://<server>:8484`). There the browser has no
 * `navigator.clipboard` at all: that needs HTTPS or localhost. So there is a second way, the copy command of the
 * browser. It copies what is marked on the page and works without HTTPS, as long as it runs inside a click.
 *
 * `mark` marks the value the person sees, and nothing else. It is called only for the second way, so that after a
 * failure of both the value stands marked and Strg+C is all that is left to do.
 */
export async function copyText(value: string, mark: () => void): Promise<boolean> {
  if (navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Refused (no permission, or the page is not in front): the copy command is tried next.
    }
  }
  mark();
  try {
    // Deprecated, and still the only way to the clipboard that browsers offer without HTTPS.
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  }
}
