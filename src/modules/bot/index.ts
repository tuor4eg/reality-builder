export interface IncomingMessage {
  readonly kind?: 'text';
  readonly conversationId: string;
  readonly userId: string;
  readonly displayName?: string;
  readonly text: string;
}
interface Sender {
  readonly conversationId: string;
  readonly userId: string;
  readonly displayName?: string;
}
export type IncomingInteraction = IncomingMessage | (Sender & {
  readonly kind: 'command';
  readonly command: string;
  readonly args?: readonly string[];
}) | (Sender & {
  readonly kind: 'action';
  readonly actionId: string;
  readonly params: unknown;
  readonly messageId?: string;
});
export type Button = { readonly kind: 'action'; readonly label: string; readonly actionId: string; readonly params: Readonly<Record<string, string>> }
  | { readonly kind: 'link'; readonly label: string; readonly url: string };
export interface ImageAttachment {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly fileName?: string;
}
export interface OutgoingMessage {
  // Already-resolved presentation text, shared by transports without exposing event/storage context.
  readonly additionalActionsText?: string;
  readonly commandMenu?: readonly { command: string; description: string }[];
  readonly image?: ImageAttachment;
  readonly replaceMessageId?: string;
  readonly text: string;
  readonly buttons?: readonly Button[];
}
export interface Recipient {
  readonly userId: string;
  readonly conversationId?: string;
}
export type ReceiveInteraction = (interaction: IncomingInteraction) => Promise<void>;
export type Disconnect = () => Promise<void>;
export interface BotTransport {
  readonly id: string;
  // A rejected connection must release resources acquired by the transport.
  connect(receive: ReceiveInteraction): Promise<Disconnect>;
  send(recipient: Recipient, message: OutgoingMessage): Promise<void>;
}
export type TransportStatus = 'stopped' | 'starting' | 'running' | 'failed';
export function createBot(
  transports: readonly BotTransport[],
  handle: (transportId: string, interaction: IncomingInteraction) => Promise<void> = async () => {},
  reportError: (error: unknown, transportId: string) => void = () => {},
) {
  const adapters = new Map(transports.map((transport) => [transport.id, transport]));
  if (adapters.size !== transports.length || transports.some(({ id }) => !/^[a-zA-Z0-9_-]{1,64}$/.test(id))) {
    throw new Error('Bot transport IDs must be unique non-empty transport codes');
  }
  const disconnectors = new Map<string, Disconnect>();
  const statuses = new Map<string, TransportStatus>(transports.map(({ id }) => [id, 'stopped']));
  const operations = new Map<string, Promise<void>>();
  const incoming = new Map(transports.map(({ id }) => [id, new Set<Promise<void>>() ]));
  const accepting = new Set<string>();
  function adapter(id: string) {
    const value = adapters.get(id);
    if (!value) throw new Error('Unknown transport: ' + id);
    return value;
  }
  function serialize(id: string, operation: () => Promise<void>) {
    adapter(id);
    const task = (operations.get(id) ?? Promise.resolve()).then(operation);
    operations.set(id, task.catch(() => {}));
    return task;
  }
  async function startTransport(id: string) {
    return serialize(id, async () => {
      if (disconnectors.has(id)) return;
      statuses.set(id, 'starting');
      accepting.add(id);
      try {
        const disconnect = await adapter(id).connect((interaction) => {
          if (!accepting.has(id)) return Promise.resolve();
          const task = Promise.resolve().then(() => handle(id, interaction)).catch((error: unknown) => reportError(error, id));
          const pending = incoming.get(id)!;
          pending.add(task);
          void task.finally(() => pending.delete(task));
          return task;
        });
        disconnectors.set(id, disconnect);
        statuses.set(id, 'running');
      } catch (error) {
        accepting.delete(id);
        statuses.set(id, 'failed');
        reportError(error, id);
      }
    });
  }
  async function stopTransport(id: string) {
    return serialize(id, async () => {
      accepting.delete(id);
      await Promise.allSettled([...incoming.get(id)!]);
      try {
        await disconnectors.get(id)?.();
        disconnectors.delete(id);
        statuses.set(id, 'stopped');
      } catch (error) {
        statuses.set(id, 'failed');
        reportError(error, id);
      }
    });
  }
  return {
    transportCount: adapters.size,
    startTransport, stopTransport,
    statuses: () => Object.fromEntries(statuses),
    async start() { await Promise.all([...adapters.keys()].map(startTransport)); },
    async stop() {
      await Promise.all([...adapters.keys()].map(stopTransport));
    },
    async send(transportId: string, recipient: Recipient, message: OutgoingMessage) {
      try {
        const transport = adapter(transportId);
        if (!['starting', 'running'].includes(statuses.get(transportId) ?? 'stopped')) {
          throw new Error('Transport is not running');
        }
        await transport.send(recipient, message);
        return true;
      } catch (error) {
        reportError(error, transportId);
        return false;
      }
    },
  };
}
