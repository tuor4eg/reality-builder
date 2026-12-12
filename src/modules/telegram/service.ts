import { createReplyService } from '../replies/service.ts';
import { commandNames } from '../replies/catalog.ts';
import { builtinReply } from '../replies/templates.ts';
import { imageFileName } from '../bot/image.ts';
import { Bot, InputFile, type Api } from 'grammy';
import { asc, count, eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { telegramChannels, telegramInbox, telegramSettings } from '../../db/schema.ts';
import type { BotTransport, OutgoingMessage, ReceiveInteraction } from '../bot/index.ts';
import { LifecycleError } from '../events/service.ts';
import { incoming, messages } from './format.ts';

// grammY's Node declarations use a polyfill signal; native Node signals are runtime-compatible.
type TelegramSignal = NonNullable<Parameters<Api['getMe']>[0]>;
type BotIdentity = Awaited<ReturnType<Api['getMe']>>;

export const commands = commandNames.map((command) => ({ command, description: builtinReply(`command.${command}`) }));
export function telegramFailure(error: unknown) {
  const code = error && typeof error === 'object' && 'error_code' in error ? Number(error.error_code) : 0;
  if (code === 401) return 'Неверный токен Telegram. Проверьте окружение.';
  if (code === 403) return 'Telegram: нет доступа к получателю или прав публикации.';
  if (code === 409) return 'Telegram: конфликт polling или установлен webhook. Остановите другой экземпляр.';
  if (code === 400) return 'Telegram отклонил параметры запроса. Проверьте назначение и права.';
  if (code === 429) return 'Telegram временно ограничил частоту запросов.';
  return 'Telegram временно недоступен или истёк таймаут запроса.';
}
export function createTelegramService(db: BetterSQLite3Database, token: string | undefined, fetcher?: typeof fetch) {
  db.insert(telegramSettings).values({ id: 1, options: { retries: 2, retryDelayMs: 1000, timeoutSeconds: 35, concurrency: 16, maxPending: 1000 } }).onConflictDoNothing().run();
  const configured = Boolean(token && /^\d+:[A-Za-z0-9_-]+$/.test(token));
  const api = configured ? new Bot(token!, { client: { ...(fetcher ? { fetch: fetcher } : {}), timeoutSeconds: 125 } }).api : undefined;
  const replies = createReplyService(db);
  const chatMenus = new Map<string, string>();
  let identity: BotIdentity | null = null;
  let state = 'stopped';
  let closed = false;
  let lastError = '';
  let receive: ReceiveInteraction | undefined;
  let polling: Promise<void> | undefined;
  let pollAbort: AbortController | undefined;
  let serial = Promise.resolve();
  const active = new Map<number, Promise<void>>();
  const controllers = new Set<AbortController>();
  const lifetime = new AbortController();
  const get = () => db.select().from(telegramSettings).where(eq(telegramSettings.id, 1)).get()!;
  function wait(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, ms);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
  async function call<T>(operation: (signal: TelegramSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal ??= lifetime.signal;
    if (!api) throw new LifecycleError('Задайте корректный TELEGRAM_BOT_TOKEN в окружении.');
    const options = get().options;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new LifecycleError('Telegram остановлен.');
      const controller = new AbortController();
      controllers.add(controller);
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, options.timeoutSeconds * 1000);
      try { return await operation(controller.signal as unknown as TelegramSignal); }
      catch (error) {
        const details = error as { error_code?: number; parameters?: { retry_after?: number } };
        const temporary = !details.error_code || details.error_code === 429 || details.error_code >= 500;
        if (signal?.aborted || !temporary || attempt >= options.retries) throw new LifecycleError(telegramFailure(error));
        const delay = Math.max(options.retryDelayMs, (details.parameters?.retry_after ?? 0) * 1000);
        if (delay > 60000) throw new LifecycleError(telegramFailure(error));
        await wait(delay, signal);
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controllers.delete(controller); }
    }
  }
  async function probe(signal?: AbortSignal) {
    try { identity = await call((s) => api!.getMe(s), signal); lastError = ''; return identity; }
    catch (error) { lastError = error instanceof LifecycleError ? error.message : 'Ошибка подключения Telegram'; throw new LifecycleError(lastError); }
  }
  function dispatch() {
    if (!receive || pollAbort?.signal.aborted) return;
    for (const row of db.select().from(telegramInbox).orderBy(asc(telegramInbox.id)).all()) {
      if (active.size >= get().options.concurrency) break;
      if (active.has(row.id)) continue;
      const interaction = incoming(row.update, identity?.username);
      const task = Promise.resolve().then(async () => {
        if (row.update.callback_query) {
          try { await call((s) => api!.answerCallbackQuery(row.update.callback_query!.id, { cache_time: 0 }, s)); } catch { /* Expired callbacks still reach the core's ownership and expiry checks. */ }
        }
        if (interaction) await receive!(interaction);
      }).catch(() => { lastError = 'Не удалось обработать взаимодействие Telegram.'; }).finally(() => {
        db.delete(telegramInbox).where(eq(telegramInbox.id, row.id)).run();
        active.delete(row.id);
        dispatch();
      });
      active.set(row.id, task);
    }
  }
  async function loop(signal: AbortSignal) {
    try {
      dispatch();
      while (!signal.aborted) {
        const pending = db.select({ value: count() }).from(telegramInbox).get()!.value;
        const options = get().options;
        if (pending >= options.maxPending) { await wait(options.retryDelayMs, signal); continue; }
        const updates = await call((s) => api!.getUpdates({ offset: get().offset, limit: Math.min(100, options.maxPending - pending), timeout: Math.min(50, options.timeoutSeconds - 5), allowed_updates: ['message', 'callback_query'] }, s), signal);
        if (signal.aborted) break;
        db.transaction(() => {
          for (const update of updates) {
            // No group/channel records, even in the persistent inbox.
            if (incoming(update, identity?.username)) db.insert(telegramInbox).values({ id: update.update_id, update }).onConflictDoNothing().run();
          }
          if (updates.length) db.update(telegramSettings).set({ offset: Math.max(...updates.map((update) => update.update_id)) + 1 }).where(eq(telegramSettings.id, 1)).run();
        }, { behavior: 'immediate' });
        // Invalid callbacks must also stop the Telegram spinner without registering a participant.
        for (const update of updates.filter((item) => item.callback_query && !incoming(item, identity?.username))) {
          try { await call((s) => api!.answerCallbackQuery(update.callback_query!.id, { cache_time: 0 }, s), signal); } catch { /* Nothing to process. */ }
        }
        dispatch();
      }
    } catch (error) {
      if (!signal.aborted) { state = 'failed'; lastError = error instanceof LifecycleError ? error.message : 'Ошибка polling Telegram'; }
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
    chatMenus.clear();
    if (closed || !get().enabled || !receive) return;
    state = 'starting';
    try {
      pollAbort = new AbortController();
      await probe(pollAbort.signal);
      await call((s) => api!.setMyCommands(replies.menu(), { scope: { type: 'all_private_chats' } }, s), pollAbort.signal);
      state = 'running';
      polling = loop(pollAbort.signal);
    } catch (error) { state = 'failed'; lastError = error instanceof LifecycleError ? error.message : 'Ошибка запуска Telegram'; }
  }
  function change(operation: () => Promise<void>) { const task = serial.then(operation); serial = task.catch(() => {}); return task; }
  async function deliver(destination: string, message: OutgoingMessage, channel = false) {
    const parts = messages(message, channel);
    if (!channel && message.commandMenu && /^-?[1-9]\d{0,15}$/.test(destination)) {
      const signature = JSON.stringify(message.commandMenu);
      if (chatMenus.get(destination) !== signature) {
        try {
          await call((s) => api!.setMyCommands([...message.commandMenu!], { scope: { type: 'chat', chat_id: Number(destination) } }, s));
          chatMenus.set(destination, signature);
          if (chatMenus.size > 1000) chatMenus.delete(chatMenus.keys().next().value!);
        } catch { /* An optional native menu update must not suppress the actual reply. */ }
      }
    }
    if (message.image) {
      const image = message.image;
      const fileName = imageFileName(image);
      // Measure original UTF-16 text, before HTML escaping adds entities/tags.
      const caption = message.text.length <= 1024 ? parts[0] : undefined;
      await call((s) => api!.sendPhoto(destination, new InputFile(image.data, fileName), {
        ...(caption ? { caption: caption.text, parse_mode: 'HTML' as const, reply_markup: { inline_keyboard: caption.buttons } } : {}),
      }, s));
      if (caption) return;
    }
    for (const [index, part] of parts.entries()) {
      const markup = { inline_keyboard: part.buttons };
      if (index === 0 && !message.image && message.replaceMessageId && !channel) {
        try {
          await call((s) => api!.editMessageText(destination, Number(message.replaceMessageId), part.text, { parse_mode: 'HTML', reply_markup: markup }, s));
          continue;
        } catch { /* Confirmation is committed; delivery fallback must not undo it. */ }
      }
      await call((s) => api!.sendMessage(destination, part.text, { parse_mode: 'HTML', reply_markup: markup }, s));
    }
  }
  const transport: BotTransport = {
    id: 'telegram',
    async connect(handler) { receive = handler; void change(start); return async () => { await change(stop); receive = undefined; }; },
    async send(recipient, message) { await deliver(recipient.conversationId ?? recipient.userId, message); },
  };
  function channels() { return db.select().from(telegramChannels).orderBy(asc(telegramChannels.id)).all(); }
  function channel(id: number) { const row = channels().find((item) => item.id === id); if (!row) throw new LifecycleError('Канал не найден'); return row; }
  async function checkChannel(id: number) {
    const row = channel(id);
    const me = await probe();
    const chat = await call((s) => api!.getChat(row.destination, s));
    if (chat.type !== 'channel') throw new LifecycleError('Назначение должно быть Telegram-каналом');
    const member = await call((s) => api!.getChatMember(chat.id, me.id, s));
    if (!(member.status === 'creator' || (member.status === 'administrator' && member.can_post_messages))) throw new LifecycleError('Боту требуется право публикации в канале');
    return chat;
  }
  return {
    transport, get, channels, probe, checkChannel,
    status: () => ({ state, lastError, tokenConfigured: configured, name: identity?.first_name ?? '', username: identity?.username ?? '', url: identity?.username ? 'https://t.me/' + identity.username : '' }),
    async configure(enabled: boolean, options: ReturnType<typeof get>['options']) {
      for (const [key, value] of Object.entries(options)) {
        const [min, max] = key === 'retries' ? [0, 10] : key === 'retryDelayMs' ? [100, 60000] : key === 'timeoutSeconds' ? [10, 120] : key === 'concurrency' ? [1, 100] : [1, 10000];
        if (!Number.isSafeInteger(value) || value < min! || value > max!) throw new LifecycleError('Некорректные ограничения Telegram');
      }
      db.update(telegramSettings).set({ enabled, options }).where(eq(telegramSettings.id, 1)).run();
      pollAbort?.abort();
      await change(start);
    },
    saveChannel(name: string, destination: string, enabled: boolean, id?: number) {
      if (!name.trim() || name.length > 100 || !/^(?:-[1-9]\d{0,15}|@[a-zA-Z][a-zA-Z0-9_]{4,31})$/.test(destination)) throw new LifecycleError('Укажите название и числовой chat ID или @username канала');
      if (id !== undefined) { channel(id); db.update(telegramChannels).set({ name: name.trim(), destination, enabled }).where(eq(telegramChannels.id, id)).run(); }
      else db.insert(telegramChannels).values({ name: name.trim(), destination, enabled }).run();
    },
    removeChannel(id: number) { channel(id); db.delete(telegramChannels).where(eq(telegramChannels.id, id)).run(); },
    async publish(id: number, message: OutgoingMessage) {
      const row = channel(id);
      if (!row.enabled) throw new LifecycleError('Канал выключен');
      await checkChannel(id);
      await deliver(row.destination, message, true);
    },
    async close() { closed = true; lifetime.abort(); pollAbort?.abort(); for (const controller of controllers) controller.abort(); await change(stop); },
  };
}
export type TelegramService = ReturnType<typeof createTelegramService>;
