import { LifecycleError } from '../events/service.ts';
import type { LlmSettingsService } from './settings.ts';
import type { LlmSnapshot, ProfileName } from './types.ts';

export interface ChatMessage { role: 'system' | 'user'; content: string }
export function isPermanentLlmError(error: unknown) {
  return error instanceof LifecycleError && 'permanentLlmFailure' in error && error.permanentLlmFailure === true;
}
export function buildChatRequest(snapshot: LlmSnapshot, messages: readonly ChatMessage[], profileName: ProfileName = 'moderation'): Record<string, unknown> {
  const profile = snapshot.profiles[profileName];
  let formattedMessages = messages;
  if (profile.responseFormat?.type === 'json_object' && !messages.some((message) => /\bjson\b/i.test(message.content))) {
    if (!messages.length) throw Object.assign(new LifecycleError('Для JSON-режима нужен непустой запрос'), { permanentLlmFailure: true });
    const systemIndex = messages.findIndex((message) => message.role === 'system');
    const instructionIndex = systemIndex >= 0 ? systemIndex : 0;
    // JSON output mode is already explicitly selected in settings. Some compatible APIs
    // additionally require the literal word JSON in the messages, not just response_format.
    formattedMessages = messages.map((message, index) => index === instructionIndex
      ? { ...message, content: message.content + '\n\nReturn the response as a JSON object.' } : message);
  }
  return {
    ...profile.extraParameters,
    model: profile.model, messages: formattedMessages, stream: false, max_tokens: profile.maxOutputTokens,
    ...(profile.temperature === null ? {} : { temperature: profile.temperature }),
    ...(profile.topP === null ? {} : { top_p: profile.topP }),
    ...(profile.responseFormat === null ? {} : { response_format: profile.responseFormat }),
  };
}
interface QueuedRequest {
  snapshot: LlmSnapshot;
  probe: boolean;
  operation: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}
export function createLlmClient(
  settings: LlmSettingsService,
  apiKey: string | undefined,
  fetchRequest: typeof fetch = fetch,
) {
  const queue: QueuedRequest[] = [];
  const active = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  let closed = false;

  function drain() {
    if (closed) return;
    const current = settings.snapshot().connection;
    while (queue.length) {
      const next = queue[0]!;
      if (!current.enabled && !next.probe) {
        queue.shift()!.reject(new LifecycleError('LLM выключен.'));
        continue;
      }
      if (active.size >= current.maxConcurrent) break;
      queue.shift();
      const task = Promise.resolve().then(next.operation).then(next.resolve, next.reject).finally(() => {
        active.delete(task);
        drain();
      });
      active.add(task);
    }
  }
  function schedule<T>(snapshot: LlmSnapshot, operation: () => Promise<T>, probe: boolean): Promise<T> {
    if (closed) return Promise.reject(new LifecycleError('Клиент LLM остановлен.'));
    if (!apiKey) return Promise.reject(new LifecycleError('Задайте LLM_API_KEY в окружении приложения.'));
    if (!probe && !snapshot.connection.enabled) return Promise.reject(new LifecycleError('LLM выключен.'));
    const current = settings.snapshot().connection;
    const capacity = Math.min(current.maxConcurrent, snapshot.connection.maxConcurrent);
    if ((queue.length > 0 || active.size >= capacity) && queue.length >= Math.min(current.maxQueue, snapshot.connection.maxQueue)) {
      return Promise.reject(new LifecycleError('Очередь запросов LLM заполнена. Повторите позже.'));
    }
    return new Promise<T>((resolve, reject) => {
      queue.push({ snapshot, probe, operation, resolve: (value) => resolve(value as T), reject });
      drain();
    });
  }
  async function request(snapshot: LlmSnapshot, path: string, body?: unknown, beforeAttempt?: () => void) {
    for (let attempt = 0; attempt <= snapshot.connection.retries; attempt++) {
      if (closed) throw new LifecycleError('Клиент LLM остановлен.');
      settings.reserveDaily(snapshot.connection.dailyLimit, beforeAttempt);
      const controller = new AbortController();
      controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), snapshot.connection.timeoutMs);
      try {
        const response = await fetchRequest(snapshot.connection.baseUrl.replace(/\/+$/, '') + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            Authorization: 'Bearer ' + apiKey,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'error', signal: controller.signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          if ((response.status === 429 || response.status >= 500) && attempt < snapshot.connection.retries) continue;
          const error = new LifecycleError('API LLM вернул HTTP ' + response.status + '. Проверьте подключение и профиль.');
          if ([400, 401, 402, 403, 404, 405, 422].includes(response.status)) {
            throw Object.assign(error, { permanentLlmFailure: true });
          }
          throw error;
        }
        try { return await response.json() as unknown; }
        catch (error) {
          if (error instanceof SyntaxError && !controller.signal.aborted) {
            throw new LifecycleError('API LLM вернул некорректный JSON или неполный ответ.');
          }
          throw error;
        }
      } catch (error) {
        if (error instanceof LifecycleError) throw error;
        if (attempt === snapshot.connection.retries) {
          throw new LifecycleError('Запрос LLM не выполнен: таймаут или ошибка соединения.');
        }
      } finally {
        clearTimeout(timer);
        controllers.delete(controller);
      }
    }
    throw new LifecycleError('Запрос LLM не выполнен.');
  }
  async function listModels() {
    const snapshot = settings.snapshot();
    const data = await schedule(snapshot, () => request(snapshot, '/models'), true);
    if (!data || typeof data !== 'object' || !('data' in data) || !Array.isArray(data.data)) {
      throw new LifecycleError('API вернул неожиданный список моделей.');
    }
    const ids: string[] = [];
    for (const item of data.data) {
      if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string' ||
          !item.id.trim() || item.id.length > 200) continue;
      if (apiKey && item.id.includes(apiKey)) throw new LifecycleError('API вернул некорректный идентификатор модели.');
      ids.push(item.id);
    }
    if (data.data.length && !ids.length) throw new LifecycleError('API вернул некорректные идентификаторы моделей.');
    return [...new Set(ids)].sort((first, second) => first.localeCompare(second));
  }
  const unsubscribe = settings.subscribe(drain);
  return {
    redact(text: string) { return apiKey ? text.replaceAll(apiKey, '[скрыто]') : text; },
    async complete(snapshot: LlmSnapshot, messages: readonly ChatMessage[], profileName: ProfileName, beforeAttempt?: () => void) {
      const data = await schedule(snapshot, () => request(snapshot, '/chat/completions',
        buildChatRequest(snapshot, messages, profileName), beforeAttempt), false);
      const result = data as { choices?: { finish_reason?: string; message?: { content?: unknown } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number } };
      const choice = result?.choices?.[0];
      if (!choice || choice.finish_reason === 'length' || typeof choice.message?.content !== 'string' || !choice.message.content.trim()) {
        throw new LifecycleError('LLM не вернул полный текстовый ответ. Проверьте профиль и лимит токенов.');
      }
      const valid = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      return {
        content: apiKey ? choice.message.content.replaceAll(apiKey, '[скрыто]') : choice.message.content,
        promptTokens: valid(result.usage?.prompt_tokens) ? result.usage!.prompt_tokens! : 0,
        completionTokens: valid(result.usage?.completion_tokens) ? result.usage!.completion_tokens! : 0,
        usageComplete: valid(result.usage?.prompt_tokens) && valid(result.usage?.completion_tokens),
      };
    },
    async chat(snapshot: LlmSnapshot, messages: readonly ChatMessage[], probe = false, profileName: ProfileName = 'moderation') {
      const data = await schedule(snapshot, () => request(snapshot, '/chat/completions', buildChatRequest(snapshot, messages, profileName)), probe);
      const result = data as { choices?: { finish_reason?: string; message?: { content?: unknown } }[] };
      const choice = result?.choices?.[0];
      if (!choice || choice.finish_reason === 'length' || typeof choice.message?.content !== 'string' || !choice.message.content.trim()) {
        throw new LifecycleError('LLM не вернул полный текстовый ответ. Проверьте профиль и лимит токенов.');
      }
      return choice.message.content;
    },
    listModels,
    async testConnection() {
      return { modelCount: (await listModels()).length };
    },
    status: () => ({ active: active.size, queued: queue.length }),
    async close() {
      closed = true;
      unsubscribe();
      for (const entry of queue.splice(0)) entry.reject(new LifecycleError('Клиент LLM остановлен.'));
      for (const controller of controllers) controller.abort();
      await Promise.allSettled([...active]);
    },
  };
}
export type LlmClient = ReturnType<typeof createLlmClient>;
