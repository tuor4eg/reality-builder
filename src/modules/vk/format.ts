import { builtinReply } from '../replies/templates.ts';
import type { Button, IncomingInteraction, OutgoingMessage } from '../bot/index.ts';

// Action order matches the bot core. VK callback payload is a short JSON string, max 255 characters.
const actions = ['info', 'rules', 'join', 'task', 'status', 'subscriptions', 'announcements-on', 'announcements-off', 'notifications-on', 'notifications-off', 'submission-confirm', 'submission-rewrite'];
const textLimit = 4000;
const labelLimit = 40;
const inlineLimit = 10;

export const apiVersion = '5.199';

export interface VkMessage {
  id?: number;
  date?: number;
  peer_id?: number;
  from_id?: number;
  text?: string;
  out?: number;
  conversation_message_id?: number;
  payload?: unknown;
}

export interface VkUpdate {
  type?: string;
  event_id?: string;
  v?: string;
  group_id?: number;
  object?: VkMessage & {
    message?: VkMessage;
    user_id?: number;
    peer_id?: number;
    event_id?: string;
    payload?: unknown;
    conversation_message_id?: number;
  };
}

export interface VkPart {
  readonly text: string;
  readonly keyboard?: string;
}

interface Community {
  readonly id: number;
  readonly name: string;
  readonly screenName: string;
}

export function callbackPayload(actionId: string, params: Readonly<Record<string, string>>) {
  const code = actions.indexOf(actionId);
  if (code < 0 || Object.keys(params).length !== 1 || !/^[a-f0-9]{48}$/.test(params.token ?? '')) throw new Error('Unsupported action button');
  const payload = JSON.stringify({ v: code.toString(36) + ':' + params.token });
  if (payload.length > 255) throw new Error('Callback payload exceeds VK limit');
  return payload;
}

function privateSender(userId: number, peerId: number) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || userId >= 2_000_000_000) return null;
  if (!Number.isSafeInteger(peerId) || peerId !== userId) return null;
  return { conversationId: String(peerId), userId: String(userId) };
}

function payloadObject(payload: unknown): Record<string, unknown> | null {
  let value = payload;
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown; } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function actionFromPayload(payload: unknown) {
  const body = payloadObject(payload);
  const match = typeof body?.v === 'string' ? /^([0-9a-z]):([a-f0-9]{48})$/.exec(body.v) : null;
  const actionId = match ? actions[parseInt(match[1]!, 36)] : undefined;
  return actionId && match ? { actionId, token: match[2]! } : null;
}

function messageBody(update: VkUpdate): VkMessage | null {
  const object = update.object;
  if (!object) return null;
  if (object.message && typeof object.message === 'object') return object.message;
  if (typeof object.from_id === 'number' && typeof object.peer_id === 'number') return object;
  return null;
}

export function incoming(update: VkUpdate, displayName?: string): IncomingInteraction | null {
  if (!update || typeof update !== 'object') return null;
  const name = displayName ? { displayName } : {};
  if (update.type === 'message_event') {
    const object = update.object;
    if (!object || typeof object.user_id !== 'number' || typeof object.peer_id !== 'number') return null;
    const sender = privateSender(object.user_id, object.peer_id);
    const action = sender && actionFromPayload(object.payload);
    if (!sender || !action) return null;
    const messageId = Number.isSafeInteger(object.conversation_message_id) && object.conversation_message_id! > 0
      ? { messageId: String(object.conversation_message_id) } : {};
    return { ...sender, ...name, kind: 'action', actionId: action.actionId, params: { token: action.token }, ...messageId };
  }
  if (update.type !== 'message_new') return null;
  const message = messageBody(update);
  if (!message || message.out === 1 || typeof message.from_id !== 'number' || typeof message.peer_id !== 'number') return null;
  const sender = privateSender(message.from_id, message.peer_id);
  if (!sender) return null;
  const command = typeof message.text === 'string'
    ? /^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(message.text) : null;
  if (command) {
    const raw = command[2]?.trim() ?? '';
    return { ...sender, ...name, kind: 'command', command: command[1]!.toLowerCase(), args: raw ? raw.split(/\s+/) : [] };
  }
  // Community "Начать" sends this payload instead of a slash command.
  const payload = payloadObject(message.payload);
  if (payload?.command === 'start' && typeof payload.v !== 'string') {
    return { ...sender, ...name, kind: 'command', command: 'start', args: [] };
  }
  if (typeof message.text !== 'string' || !message.text) return null;
  return { ...sender, ...name, kind: 'text', text: message.text };
}

export function readCommunity(response: unknown, groupId: number): Community | null {
  const list = Array.isArray(response) ? response
    : response && typeof response === 'object' && Array.isArray((response as { groups?: unknown }).groups)
      ? (response as { groups: unknown[] }).groups : [];
  const group = list.find((item) => !!item && typeof item === 'object' && Number((item as { id?: unknown }).id) === groupId) as { name?: unknown; screen_name?: unknown } | undefined;
  if (!group) return null;
  const screenName = typeof group.screen_name === 'string' && /^[A-Za-z0-9_.]{1,64}$/.test(group.screen_name) ? group.screen_name : '';
  return { id: groupId, name: typeof group.name === 'string' ? group.name : '', screenName };
}

export function longPollReady(response: unknown) {
  if (!response || typeof response !== 'object') return false;
  const value = response as { is_enabled?: unknown; events?: unknown };
  const events = value.events && typeof value.events === 'object' ? value.events as Record<string, unknown> : {};
  return Boolean(value.is_enabled) && Boolean(events.message_new) && Boolean(events.message_event);
}

function buttonLabel(text: string) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) throw new Error('Empty VK button label');
  const points = [...normalized];
  return points.length <= labelLimit ? normalized : points.slice(0, labelLimit - 1).join('') + '…';
}

function buttonUrl(value: string) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsafe button URL');
  return url.href;
}

function keyboard(buttons: readonly Button[]) {
  const width = buttons.length > 6 ? 2 : 1;
  const rows: { action: Record<string, string>; color?: string }[][] = [];
  for (let index = 0; index < buttons.length; index += width) {
    rows.push(buttons.slice(index, index + width).map((button) => {
      if (button.kind === 'link') return { action: { type: 'open_link', label: buttonLabel(button.label), link: buttonUrl(button.url) } };
      const color = button.actionId === 'submission-confirm' || button.actionId === 'join' ? 'positive'
        : button.actionId === 'submission-rewrite' ? 'negative' : 'secondary';
      return { color, action: { type: 'callback', label: buttonLabel(button.label), payload: callbackPayload(button.actionId, button.params) } };
    }));
  }
  if (rows.length > 6) throw new Error('VK keyboard exceeds row limit');
  return JSON.stringify({ inline: true, buttons: rows });
}

export function messages(message: OutgoingMessage): VkPart[] {
  // Photo sends do not edit an existing message, so use the full messages.send allowance.
  const maximumTextLength = message.image && message.text.length <= 9000 ? 9000 : textLimit;
  const chunks: string[] = [];
  let chunk = '';
  for (const point of message.text) {
    if (chunk.length + point.length > maximumTextLength) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += point;
  }
  if (chunk) chunks.push(chunk);
  if (!chunks.length && message.image) chunks.push('');
  if (!chunks.length) throw new Error('Empty VK message');
  const buttons = [...(message.buttons ?? [])];
  const groups: Button[][] = [];
  for (let index = 0; index < buttons.length; index += inlineLimit) groups.push(buttons.slice(index, index + inlineLimit));
  const parts: VkPart[] = chunks.map((text, index) => {
    const group = index === chunks.length - 1 ? groups[0] : undefined;
    return group ? { text, keyboard: keyboard(group) } : { text };
  });
  for (const group of groups.slice(1)) parts.push({ text: message.additionalActionsText ?? builtinReply('menu.additional_actions'), keyboard: keyboard(group) });
  return parts;
}
