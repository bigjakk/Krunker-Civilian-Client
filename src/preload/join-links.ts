import { savedConsole as _console } from './saved-console';

// Krunker's join rejects demo links; loading the page opens them.
function demoURL(text: string): string | null {
  const trimmed = text.trim();
  const url = URL.parse(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  if (!url || !/^(www\.)?krunker\.io$/.test(url.hostname) || url.pathname !== '/' || !url.searchParams.get('demo')) return null;
  return `https://krunker.io/${url.search}`;
}

export function hookJoinLinks(): void {
  // The menu's JOIN button hands the clipboard straight to Krunker's join logic, skipping joinGame.
  document.addEventListener('click', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('#menuBtnJoin')) return;
    navigator.clipboard.readText().then((text) => {
      const url = demoURL(text);
      if (url) window.location.href = url;
    }).catch(() => {});
  }, true);

  const w = window as any;
  const joinGame = w.joinGame;
  if (typeof joinGame !== 'function') {
    _console.warn('[KCC] joinGame not found, Join window links unchanged');
    return;
  }
  w.joinGame = (...args: unknown[]) => {
    const url = demoURL((document.getElementById('gameURL') as HTMLInputElement | null)?.value ?? '');
    if (url) window.location.href = url;
    else return joinGame(...args);
  };
}
