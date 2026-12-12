import { imageFileName } from '../bot/image.ts';
import type { ImageAttachment } from '../bot/index.ts';
import { randomInt } from 'node:crypto';
import { asc, count, eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { vkInbox, vkSettings } from '../../db/schema.ts';
import type { BotTransport, OutgoingMessage, ReceiveInteraction } from '../bot/index.ts';
import { LifecycleError } from '../events/service.ts';
import { apiVersion, incoming, longPollReady, messages, readCommunity, type VkUpdate } from './format.ts';

type Options = { retries: number; retryDelayMs: number; timeoutSeconds: number; concurrency: number; maxPending: number };
interface Session { server: string; key: string; ts: string }
interface Identity { id: number; name: string; screenName: string }

const methods = new Set(['photos.getMessagesUploadServer', 'photos.saveMessagesPhoto', 'messages.send', 'messages.edit', 'messages.sendMessageEventAnswer', 'groups.getById', 'groups.getLongPollServer', 'groups.getLongPollSettings', 'users.get']);

export function vkFailure(error: unknown) {
  if (error instanceof LifecycleError) return error.message;
  const code = error && typeof error === 'object' && 'error_code' in error ? Number(error.error_code) : 0;
  if (code === 5) return 'Неверный токен ВКонтакте. Проверьте окружение.';
  if (code === 6 || code === 9 || code === 29) return 'ВКонтакте временно ограничил частоту запросов.';
  if (code === 7 || code === 15 || code === 27 || code === 28) return 'ВКонтакте: нет доступа. Проверьте права токена и ID сообщества.';
  if (code === 100) return 'ВКонтакте отклонил параметры запроса. Проверьте ID сообщества и настройки Long Poll.';
  if (code === 901) return 'ВКонтакте: пользователь не разрешил сообщения сообщества.';
  if (code === 914) return 'ВКонтакте отклонил сообщение: превышен лимит длины.';
  return 'ВКонтакте временно недоступен или истёк таймаут запроса.';
}

function temporary(error: unknown) {
  const code = error && typeof error === 'object' && 'error_code' in error ? Number(error.error_code) : 0;
  return !code || code === 1 || code === 6 || code === 9 || code === 10 || code === 29 || code === 429 || code >= 500;
}

function fail(code: number) {
  return Object.assign(new Error('VK request failed'), { error_code: code });
}

function readSession(response: unknown): Session | null {
  if (!response || typeof response !== 'object') return null;
  const value = response as { server?: unknown; key?: unknown; ts?: unknown };
  if (typeof value.server !== 'string' || !value.server || typeof value.key !== 'string' || !value.key) return null;
  if (typeof value.ts !== 'string' && typeof value.ts !== 'number') return null;
  const ts = String(value.ts);
  return ts ? { server: value.server, key: value.key, ts } : null;
}

function readName(response: unknown) {
  if (!Array.isArray(response)) return '';
  const row = response[0];
  if (!row || typeof row !== 'object') return '';
  const value = row as { first_name?: unknown; last_name?: unknown };
  const name = [value.first_name, value.last_name].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join(' ').trim();
  return name.length > 256 ? '' : name;
}

function callbackTarget(update: VkUpdate) {
  const object = update.type === 'message_event' ? update.object : undefined;
  if (!object || typeof object.event_id !== 'string' || !object.event_id) return null;
  if (!Number.isSafeInteger(object.user_id) || !Number.isSafeInteger(object.peer_id)) return null;
  return { event_id: object.event_id, user_id: object.user_id!, peer_id: object.peer_id! };
}

export function createVkService(db: BetterSQLite3Database, token: string | undefined, fetcher: typeof fetch = fetch) {
  db.insert(vkSettings).values({ id: 1, options: { retries: 2, retryDelayMs: 1000, timeoutSeconds: 35, concurrency: 16, maxPending: 1000 } }).onConflictDoNothing().run();
  const configured = Boolean(token && /^[\x21-\x7E]{20,2048}$/.test(token));
  let identity: Identity | null = null;
  let state = 'stopped';
  let closed = false;
  let lastError = '';
  let receive: ReceiveInteraction | undefined;
  let polling: Promise<void> | undefined;
  let pollAbort: AbortController | undefined;
  let serial = Promise.resolve();
  const active = new Map<number, Promise<void>>();
  const controllers = new Set<AbortController>();
  const names = new Map<string, string>();
  const lifetime = new AbortController();
  const get = () => db.select().from(vkSettings).where(eq(vkSettings.id, 1)).get()!;
  function wait(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, ms);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
  function delayFor(error: unknown, options: Options) {
    const retryAfter = error && typeof error === 'object' && 'retry_after' in error ? Number(error.retry_after) : 0;
    return Math.max(options.retryDelayMs, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0);
  }
  async function api(method: string, params: Record<string, string | number>, signal: AbortSignal) {
    if (!configured || !token) throw new LifecycleError('Задайте корректный VK_BOT_TOKEN в окружении.');
    if (!methods.has(method)) throw new LifecycleError('Неподдерживаемый метод ВКонтакте.');
    const body = new URLSearchParams();
    body.set('v', apiVersion);
    body.set('access_token', token);
    for (const [key, value] of Object.entries(params)) body.set(key, String(value));
    // Token stays in the POST body and must never be copied into errors or logs.
    const response = await fetcher('https://api.vk.com/method/' + method, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal, redirect: 'error',
    });
    if (!response.ok) throw fail(response.status === 429 ? 6 : response.status >= 500 ? 10 : response.status);
    let payload: { response?: unknown; error?: { error_code?: number } };
    try { payload = await response.json() as { response?: unknown; error?: { error_code?: number } }; }
    catch { throw fail(10); }
    if (payload.error) throw fail(Number(payload.error.error_code) || 1);
    if (!('response' in payload)) throw fail(10);
    return payload.response;
  }
  async function call<T>(operation: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal ??= lifetime.signal;
    const options = get().options;
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new LifecycleError('ВКонтакте остановлен.');
      const controller = new AbortController();
      controllers.add(controller);
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, options.timeoutSeconds * 1000);
      try { return await operation(controller.signal); }
      catch (error) {
        if (signal.aborted) throw new LifecycleError('ВКонтакте остановлен.');
        if (error instanceof LifecycleError || !temporary(error) || attempt >= options.retries) throw new LifecycleError(vkFailure(error));
        const delay = delayFor(error, options);
        if (delay > 60000) throw new LifecycleError(vkFailure(error));
        await wait(delay, signal);
      } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); controllers.delete(controller); }
    }
  }
  function pollUrl(session: Session, ts: string, waitSeconds: number) {
    const url = new URL(session.server);
    if (url.protocol !== 'https:' || url.username || url.password || !/^(?:[a-z0-9-]+\.)*vk\.(?:com|ru)$/i.test(url.hostname)) {
      throw new LifecycleError('ВКонтакте вернул небезопасный адрес Long Poll.');
    }
    url.searchParams.set('act', 'a_check');
    url.searchParams.set('key', session.key);
    url.searchParams.set('ts', ts);
    url.searchParams.set('wait', String(waitSeconds));
    return url;
  }
  async function probe(signal?: AbortSignal) {
    identity = null;
    if (!configured) throw new LifecycleError('Задайте корректный VK_BOT_TOKEN в окружении.');
    const groupId = get().groupId;
    if (!groupId) throw new LifecycleError('Укажите ID сообщества ВКонтакте.');
    try {
      const community = readCommunity(await call((s) => api('groups.getById', { group_id: groupId }, s), signal), groupId);
      if (!community) throw new LifecycleError('Сообщество ВКонтакте не найдено.');
      const session = readSession(await call((s) => api('groups.getLongPollServer', { group_id: groupId }, s), signal));
      if (!session) throw new LifecycleError('ВКонтакте не выдал параметры Long Poll.');
      const settings = await call((s) => api('groups.getLongPollSettings', { group_id: groupId }, s), signal);
      if (!longPollReady(settings)) throw new LifecycleError('Включите Bots Long Poll и события входящих сообщений и callback-кнопок в настройках сообщества.');
      identity = community;
      lastError = '';
      return identity;
    } catch (error) {
      identity = null;
      lastError = error instanceof LifecycleError ? error.message : 'Ошибка подключения ВКонтакте';
      throw new LifecycleError(lastError);
    }
  }
  async function lookup(userId: string) {
    const cached = names.get(userId);
    if (cached) return cached;
    try {
      const name = readName(await call((s) => api('users.get', { user_ids: userId }, s)));
      if (!name) return undefined;
      names.set(userId, name);
      return name;
    } catch { return undefined; }
  }
  async function answer(update: VkUpdate, signal?: AbortSignal) {
    const target = callbackTarget(update);
    if (!target) return;
    try { await call((s) => api('messages.sendMessageEventAnswer', target, s), signal); } catch { /* An expired callback still reaches the core checks when the event is stored. */ }
  }
  function dispatch() {
    if (!receive || pollAbort?.signal.aborted) return;
    for (const row of db.select().from(vkInbox).orderBy(asc(vkInbox.id)).all()) {
      if (active.size >= get().options.concurrency) break;
      if (active.has(row.id)) continue;
      const task = Promise.resolve().then(async () => {
        if (row.update.type === 'message_event') await answer(row.update);
        const interaction = incoming(row.update);
        if (!interaction || !receive) return;
        const name = await lookup(interaction.userId);
        await receive({ ...interaction, ...(name ? { displayName: name } : {}) });
      }).catch(() => { lastError = 'Не удалось обработать взаимодействие ВКонтакте.'; }).finally(() => {
        db.delete(vkInbox).where(eq(vkInbox.id, row.id)).run();
        active.delete(row.id);
        dispatch();
      });
      active.set(row.id, task);
    }
  }
  async function ensureSession(signal: AbortSignal) {
    const groupId = get().groupId;
    if (!groupId) throw new LifecycleError('Укажите ID сообщества ВКонтакте.');
    const fresh = readSession(await call((s) => api('groups.getLongPollServer', { group_id: groupId }, s), signal));
    if (!fresh) throw new LifecycleError('ВКонтакте не выдал параметры Long Poll.');
    if (!get().ts) db.update(vkSettings).set({ ts: fresh.ts }).where(eq(vkSettings.id, 1)).run();
    return fresh;
  }
  async function poll(session: Session, signal: AbortSignal) {
    const options = get().options;
    const waitSeconds = Math.min(25, Math.max(1, options.timeoutSeconds - 5));
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new LifecycleError('ВКонтакте остановлен.');
      const controller = new AbortController();
      controllers.add(controller);
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, options.timeoutSeconds * 1000);
      try {
        const response = await fetcher(pollUrl(session, get().ts || session.ts, waitSeconds), { signal: controller.signal, redirect: 'error' });
        if (!response.ok) throw fail(response.status === 429 ? 6 : response.status >= 500 ? 10 : response.status);
        const body = await response.json() as { ts?: unknown; updates?: unknown; failed?: unknown };
        if (typeof body.failed === 'number') return { failed: body.failed, ts: typeof body.ts === 'string' || typeof body.ts === 'number' ? String(body.ts) : '' };
        if ((typeof body.ts !== 'string' && typeof body.ts !== 'number') || body.ts === '' || !Array.isArray(body.updates)) throw fail(10);
        return { failed: 0, ts: String(body.ts), updates: body.updates as VkUpdate[] };
      } catch (error) {
        if (signal.aborted) throw new LifecycleError('ВКонтакте остановлен.');
        if (error instanceof LifecycleError || !temporary(error) || attempt >= options.retries) throw new LifecycleError(vkFailure(error));
        const delay = delayFor(error, options);
        if (delay > 60000) throw new LifecycleError(vkFailure(error));
        await wait(delay, signal);
      } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); controllers.delete(controller); }
    }
  }
  async function loop(signal: AbortSignal) {
    let session: Session | undefined;
    try {
      dispatch();
      while (!signal.aborted) {
        const pending = db.select({ value: count() }).from(vkInbox).get()!.value;
        if (pending >= get().options.maxPending) { await wait(get().options.retryDelayMs, signal); continue; }
        session ??= await ensureSession(signal);
        const result = await poll(session, signal);
        if (signal.aborted) break;
        if (result.failed === 1) {
          if (result.ts) db.update(vkSettings).set({ ts: result.ts }).where(eq(vkSettings.id, 1)).run();
          else await wait(get().options.retryDelayMs, signal);
          continue;
        }
        if (result.failed === 2) { session = undefined; continue; }
        if (result.failed === 3) { session = undefined; db.update(vkSettings).set({ ts: '' }).where(eq(vkSettings.id, 1)).run(); continue; }
        if (result.failed) throw new LifecycleError('ВКонтакте вернул неизвестную ошибку Long Poll.');
        const groupId = get().groupId;
        const updates = result.updates ?? [];
        db.transaction(() => {
          for (const update of updates) {
            if (groupId && update.group_id !== undefined && update.group_id !== groupId) continue;
            const eventId = update.event_id;
            if (typeof eventId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(eventId)) continue;
            if (incoming(update)) db.insert(vkInbox).values({ eventId, update }).onConflictDoNothing().run();
          }
          db.update(vkSettings).set({ ts: result.ts }).where(eq(vkSettings.id, 1)).run();
        }, { behavior: 'immediate' });
        for (const update of updates) {
          if (update.type === 'message_event' && callbackTarget(update) && !incoming(update)) await answer(update, signal);
        }
        dispatch();
      }
    } catch (error) {
      if (!signal.aborted) { state = 'failed'; lastError = error instanceof LifecycleError ? error.message : 'Ошибка polling ВКонтакте'; }
    }
  }
  async function stop() {
    pollAbort?.abort();
    await polling;
    await Promise.allSettled([...active.values()]);
    polling = undefined;
    state = 'stopped';
  }
  async function start() {
    await stop();
    if (closed || !get().enabled || !receive) return;
    state = 'starting';
    try {
      pollAbort = new AbortController();
      if (!configured) throw new LifecycleError('Задайте корректный VK_BOT_TOKEN в окружении.');
      if (!get().groupId) throw new LifecycleError('Укажите ID сообщества ВКонтакте.');
      await probe(pollAbort.signal);
      state = 'running';
      polling = loop(pollAbort.signal);
    } catch (error) { state = 'failed'; lastError = error instanceof LifecycleError ? error.message : 'Ошибка запуска ВКонтакте'; }
  }
  function change(operation: () => Promise<void>) { const task = serial.then(operation); serial = task.catch(() => {}); return task; }
  async function uploadPhoto(peerId: string, image: ImageAttachment): Promise<string> {
    const fileName = imageFileName(image);
    const server = await call((s) => api('photos.getMessagesUploadServer', { peer_id: peerId }, s));
    const address = server && typeof server === 'object' ? (server as { upload_url?: unknown }).upload_url : null;
    let url: URL;
    try { if (typeof address !== 'string') throw new Error(); url = new URL(address); }
    catch { throw new LifecycleError('ВКонтакте не выдал адрес загрузки изображения.'); }
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      !/^(?:[a-z0-9-]+\.)*(?:vk\.com|vk\.ru|userapi\.com|vkuserphoto\.ru)$/i.test(url.hostname)) {
      throw new LifecycleError('ВКонтакте вернул небезопасный адрес загрузки изображения.');
    }
    const uploaded = await call(async (signal) => {
      // Rebuild multipart data on every retry. Never send the API token to the upload host.
      const form = new FormData();
      form.set('photo', new Blob([new Uint8Array(image.data)], { type: image.mimeType }), fileName);
      const response = await fetcher(url, { method: 'POST', body: form, signal, redirect: 'error' });
      if (!response.ok) throw fail(response.status >= 500 ? 10 : response.status === 429 ? 6 : response.status);
      let value: unknown;
      try { value = await response.json(); } catch { throw fail(10); }
      const result = value as { server?: unknown; photo?: unknown; hash?: unknown } | null;
      if (!result || !Number.isSafeInteger(result.server) || Number(result.server) <= 0 ||
        typeof result.photo !== 'string' || !result.photo || result.photo === '[]' || result.photo.length > 100000 ||
        typeof result.hash !== 'string' || !result.hash || result.hash.length > 4096) throw fail(10);
      return { server: Number(result.server), photo: result.photo, hash: result.hash };
    });
    const saved = await call((s) => api('photos.saveMessagesPhoto', uploaded, s));
    const photo = Array.isArray(saved) && saved.length === 1 ? saved[0] as { owner_id?: unknown; id?: unknown; access_key?: unknown } : null;
    if (!photo || !Number.isSafeInteger(photo.owner_id) || Number(photo.owner_id) === 0 || !Number.isSafeInteger(photo.id) || Number(photo.id) <= 0 ||
      (photo.access_key !== undefined && (typeof photo.access_key !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(photo.access_key)))) {
      throw new LifecycleError('ВКонтакте не сохранил изображение.');
    }
    return 'photo' + photo.owner_id + '_' + photo.id + (photo.access_key ? '_' + photo.access_key : '');
  }
  async function deliver(peerId: string, message: OutgoingMessage) {
    if (!/^[1-9]\d{0,15}$/.test(peerId)) throw new LifecycleError('Некорректный получатель ВКонтакте.');
    const parts = messages(message);
    const attachment = message.image ? await uploadPhoto(peerId, message.image) : null;
    const combined = message.text.length <= 9000;
    if (attachment && !combined) {
      const randomId = randomInt(1, 2_147_483_647);
      await call((s) => api('messages.send', { peer_id: peerId, random_id: randomId, attachment, disable_mentions: 1 }, s));
    }
    for (const [index, part] of parts.entries()) {
      const randomId = randomInt(1, 2_147_483_647);
      if (index === 0 && !message.image && message.replaceMessageId && /^[1-9]\d{0,15}$/.test(message.replaceMessageId)) {
        try {
          await call((s) => api('messages.edit', {
            peer_id: peerId, cmid: message.replaceMessageId!, message: part.text, disable_mentions: 1,
            keyboard: part.keyboard ?? '{"inline":true,"buttons":[]}',
          }, s));
          continue;
        } catch { /* Confirmation is committed; delivery fallback must not undo it. */ }
      }
      await call((s) => api('messages.send', {
        peer_id: peerId, random_id: randomId, message: part.text, disable_mentions: 1,
        ...(attachment && combined && index === 0 ? { attachment } : {}),
        ...(part.keyboard ? { keyboard: part.keyboard } : {}),
      }, s));
    }
  }
  const transport: BotTransport = {
    id: 'vk',
    async connect(handler) { receive = handler; void change(start); return async () => { await change(stop); receive = undefined; }; },
    async send(recipient, message) { await deliver(recipient.conversationId ?? recipient.userId, message); },
  };
  function publicUrl() {
    if (identity?.screenName) return 'https://vk.me/' + identity.screenName;
    return get().groupId ? 'https://vk.me/club' + get().groupId : '';
  }
  return {
    transport, get, probe,
    status: () => ({ state, lastError, tokenConfigured: configured, groupId: get().groupId, name: identity?.name ?? '', screenName: identity?.screenName ?? '', url: publicUrl() }),
    async configure(enabled: boolean, groupId: number | null, options: Options) {
      for (const [key, value] of Object.entries(options)) {
        const [min, max] = key === 'retries' ? [0, 10] : key === 'retryDelayMs' ? [100, 60000] : key === 'timeoutSeconds' ? [10, 120] : key === 'concurrency' ? [1, 100] : [1, 10000];
        if (!Number.isSafeInteger(value) || value < min! || value > max!) throw new LifecycleError('Некорректные ограничения ВКонтакте');
      }
      if (groupId !== null && (!Number.isSafeInteger(groupId) || groupId < 1)) throw new LifecycleError('Укажите положительный числовой ID сообщества ВКонтакте');
      const previous = get();
      db.transaction(() => {
        db.update(vkSettings).set({ enabled, groupId, options, ...(previous.groupId === groupId ? {} : { ts: '' }) }).where(eq(vkSettings.id, 1)).run();
        if (previous.groupId !== groupId) db.delete(vkInbox).run();
      }, { behavior: 'immediate' });
      if (previous.groupId !== groupId) { identity = null; names.clear(); }
      pollAbort?.abort();
      await change(start);
    },
    async close() { closed = true; lifetime.abort(); pollAbort?.abort(); for (const controller of controllers) controller.abort(); await change(stop); },
  };
}
export type VkService = ReturnType<typeof createVkService>;
