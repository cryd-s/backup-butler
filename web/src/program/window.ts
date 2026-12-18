// The page in the window of the program for Windows (Wiederherstellen.exe, WebView2): there the page can tell the
// window that a restore runs, so that the window asks before it closes. In a browser, in a tab or in jsdom there is no
// `window.chrome.webview`: nothing is called and nothing throws.

/** The two messages the window knows. */
export type WindowMessage = 'zurueckholen:an' | 'zurueckholen:aus';

interface WebView {
  postMessage(message: string): void;
}

/** What WebView2 puts on `window`; missing everywhere else. */
function webview(): WebView | null {
  const chrome = (globalThis as { chrome?: { webview?: Partial<WebView> } }).chrome;
  const found = chrome?.webview;
  return found !== undefined && found !== null && typeof found.postMessage === 'function' ? (found as WebView) : null;
}

/** Whether the page runs in the program's window. */
export function inWindow(): boolean {
  return webview() !== null;
}

/** Tells the window; outside the window nothing happens. */
export function tellWindow(message: WindowMessage): void {
  const view = webview();
  if (view === null) return;
  try {
    view.postMessage(message);
  } catch {
    // A window that cannot be told is no reason to break the page.
  }
}
