import { replyCatalog } from './catalog.ts';
import type { ReplyKey, ReplyVariables } from './catalog.ts';

export function isReplyKey(key: string): key is ReplyKey { return Object.hasOwn(replyCatalog, key); }
export function substituteReply(template: string, variables: ReplyVariables): string {
  return template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (_match, name: string) => {
    if (!Object.hasOwn(variables, name)) throw new Error('Missing reply variable: ' + name);
    return String(variables[name]);
  });
}
export function builtinReply(key: ReplyKey, variables: ReplyVariables = {}): string {
  return substituteReply(replyCatalog[key].value, variables);
}
