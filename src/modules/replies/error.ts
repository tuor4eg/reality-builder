import { LifecycleError } from '../events/error.ts';
import { builtinReply } from './templates.ts';
import type { ReplyKey, ReplyVariables } from './catalog.ts';

// Keep the historical message for callers/tests. Only the bot presentation layer resolves overrides.
export class UserReplyError extends LifecycleError {
  readonly replyKey: ReplyKey;
  readonly variables: ReplyVariables;
  constructor(replyKey: ReplyKey, variables: ReplyVariables = {}) {
    super(builtinReply(replyKey, variables));
    this.replyKey = replyKey;
    this.variables = variables;
  }
}
