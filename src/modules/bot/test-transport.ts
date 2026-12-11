import type { BotTransport, IncomingInteraction, OutgoingMessage, ReceiveInteraction, Recipient } from './index.ts';

export function createTestTransport(id: string) {
  let receiver: ReceiveInteraction | undefined;
  const messages: { recipient: Recipient; message: OutgoingMessage }[] = [];
  const failures = { connect: false, send: false, stop: false };
  const transport: BotTransport = {
    id,
    async connect(receive) {
      if (failures.connect) throw new Error('Simulated connection failure');
      receiver = receive;
      return async () => {
        if (failures.stop) throw new Error('Simulated stop failure');
        receiver = undefined;
      };
    },
    async send(recipient, message) {
      if (failures.send) throw new Error('Simulated send failure');
      messages.push(structuredClone({ recipient, message }));
    },
  };
  return {
    transport, messages, failures,
    async receive(interaction: IncomingInteraction) {
      if (!receiver) throw new Error('Test transport is disconnected');
      await receiver(interaction);
    },
  };
}
