const page = document.querySelector('[data-public-page]');
const status = document.querySelector('[data-refresh-status]');
if (page) {
  const endpoint = location.pathname === '/' ? '/state' : location.pathname.replace(/\/$/, '') + '/state';
  let timer;
  let active = false;
  let stopped = false;
  let controller;
  function schedule() {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(refresh, Number(page.querySelector('[data-event-content]').dataset.refreshSeconds) * 1000);
  }
  async function refresh() {
    if (active || stopped) return;
    if (document.hidden) { schedule(); return; }
    active = true;
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(endpoint, { cache: 'no-store', credentials: 'omit', signal: controller.signal });
      if (!response.ok) throw new Error('Public state unavailable');
      const html = await response.text();
      const parsed = new DOMParser().parseFromString(html, 'text/html');
      const next = parsed.querySelector('[data-event-content]');
      if (!next) throw new Error('Invalid public state');
      const current = page.querySelector('[data-event-content]');
      if (current.outerHTML !== next.outerHTML) current.replaceWith(document.importNode(next, true));
      document.title = next.dataset.title;
      document.querySelector('meta[name="description"]').content = next.dataset.description;
      document.querySelector('meta[property="og:title"]').content = next.dataset.title;
      document.querySelector('meta[property="og:description"]').content = next.dataset.description;
      document.querySelector('meta[property="og:url"]').content = next.dataset.absoluteUrl;
      document.querySelector('link[rel="canonical"]').href = next.dataset.canonical;
      status.textContent = 'Данные обновлены.';
    } catch {
      if (!stopped) status.textContent = 'Не удалось обновить данные. Повторим автоматически.';
    } finally {
      clearTimeout(timeout);
      active = false;
      schedule();
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  window.addEventListener('pagehide', () => { stopped = true; clearTimeout(timer); controller?.abort(); });
  window.addEventListener('pageshow', () => { if (stopped) { stopped = false; void refresh(); } });
  schedule();
}
