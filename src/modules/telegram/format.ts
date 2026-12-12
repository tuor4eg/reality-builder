import type { IncomingInteraction, OutgoingMessage } from '../bot/index.ts';
import type { InlineKeyboardButton, Update } from 'grammy/types';

const actions = ['info', 'rules', 'join', 'task', 'status', 'subscriptions', 'announcements-on', 'announcements-off', 'notifications-on', 'notifications-off', 'submission-confirm', 'submission-rewrite'];
export function callbackData(actionId: string, params: Readonly<Record<string, string>>) {
  const code = actions.indexOf(actionId);
  if (code < 0 || Object.keys(params).length !== 1 || !/^[a-f0-9]{48}$/.test(params.token ?? '')) throw new Error('Unsupported action button');
  const value = code.toString(36) + ':' + params.token;
  if (Buffer.byteLength(value) > 64) throw new Error('Callback data exceeds Telegram limit');
  return value;
}
export function incoming(update: Update, username?: string): IncomingInteraction | null {
  const callback = update.callback_query;
  const message = callback?.message ?? update.message;
  const from = callback?.from ?? update.message?.from;
  if (!message || message.chat.type !== 'private' || !from || from.is_bot) return null;
  const sender = { conversationId: String(message.chat.id), userId: String(from.id), displayName: [from.first_name, from.last_name].filter(Boolean).join(' ') };
  if (callback) {
    const match = /^([0-9a-z]):([a-f0-9]{48})$/.exec(callback.data ?? '');
    const actionId = match && actions[parseInt(match[1]!, 36)];
    return actionId ? { ...sender, kind: 'action', actionId, params: { token: match![2]! }, messageId: String(message.message_id) } : null;
  }
  if (!('text' in message) || typeof message.text !== 'string') return null;
  const command = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(message.text);
  if (!command) return { ...sender, kind: 'text', text: message.text };
  if (command[2] && command[2].toLowerCase() !== username?.toLowerCase()) return null;
  return { ...sender, kind: 'command', command: command[1]!.toLowerCase(), args: command[3]?.trim().split(/\s+/) ?? [] };
}
export function escapeHtml(text: string) { return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); }
export function messages(message: OutgoingMessage, channel = false) {
  // Count UTF-16 units conservatively and never split a surrogate pair or HTML entity.
  const chunks: string[] = [];
  let chunk = '';
  for (const point of message.text) {
    if (chunk.length + point.length > 4000) { chunks.push(chunk); chunk = ''; }
    chunk += point;
  }
  if (chunk) chunks.push(chunk);
  if (!chunks.length && message.image) chunks.push('');
  if (!chunks.length) throw new Error('Empty Telegram message');
  const buttons: InlineKeyboardButton[][] = (message.buttons ?? []).map((button) => {
    if (button.kind === 'action') {
      if (channel) throw new Error('Channel publications accept link buttons only');
      return [{ text: button.label, callback_data: callbackData(button.actionId, button.params) }];
    }
    const url = new URL(button.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsafe button URL');
    return [{ text: button.label, url: url.href }];
  });
  return chunks.map((text, index) => {
    const firstLine = text.indexOf('\n');
    const html = index === 0 && firstLine > 0 && firstLine <= 200
      ? '<b>' + escapeHtml(text.slice(0, firstLine)) + '</b>' + escapeHtml(text.slice(firstLine))
      : escapeHtml(text);
    return { text: html, buttons: index === chunks.length - 1 ? buttons : [] };
  });
}
