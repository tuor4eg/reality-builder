import { createHash, randomBytes } from 'node:crypto';
import { and, eq, lte } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { createSubmissionService } from '../submissions/service.ts';
import type { SubmissionService } from '../submissions/service.ts';
import { botActions } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';
import type { EventService } from '../events/service.ts';
import type { Participant, ParticipantService } from '../participants/service.ts';
import type { Button, IncomingInteraction, OutgoingMessage } from './index.ts';

type Action = 'info' | 'rules' | 'join' | 'task' | 'status' | 'subscriptions' |
  'announcements-on' | 'announcements-off' | 'notifications-on' | 'notifications-off' | 'submission-confirm' | 'submission-rewrite';
const actions: readonly Action[] = [
  'info', 'rules', 'join', 'task', 'status', 'subscriptions',
  'announcements-on', 'announcements-off', 'notifications-on', 'notifications-off',
  'submission-confirm', 'submission-rewrite',
];
export function createBotCore(
  db: BetterSQLite3Database,
  participants: ParticipantService,
  events: EventService,
  send: (participantId: number, message: OutgoingMessage, conversationId?: string) => Promise<unknown>,
  clock = Date.now,
  answers: SubmissionService = createSubmissionService(db, participants, events, clock),
  publicEventUrl: (slug: string) => string | null = () => null,
) {
  function hash(token: string) { return createHash('sha256').update(token).digest('hex'); }
  function button(participantId: number, eventId: number | null, action: Action, label: string,
    scope?: { stageId: number; draftId: number; draftRevision: number; expiresAt: number }): Button {
    const token = randomBytes(24).toString('hex');
    db.insert(botActions).values({
      tokenHash: hash(token), participantId, eventId, action, expiresAt: clock() + 24 * 60 * 60 * 1000, ...scope,
    }).run();
    return { kind: 'action', actionId: action, params: { token }, label };
  }
  function answerPreview(participantId: number, eventId: number, stageId: number, buttons: Button[] = []): OutgoingMessage | null {
    const confirmed = answers.ownSubmission(participantId, stageId);
    if (confirmed) return {
      text: 'Ваш подтверждённый ответ:\n\n' + confirmed.text +
        '\n\nОтвет сохранён. Лимит текущего этапа исчерпан, повторное участие недоступно.' +
        (confirmed.status === 'excluded' ? '\nОтвет исключён администратором.' : ''),
      buttons,
    };
    const draft = answers.draft(participantId, stageId);
    if (!draft) return null;
    if (!draft.text) return { text: 'Отправьте новый текст ответа.', buttons };
    const stage = events.stage(stageId);
    const owner = events.event(eventId);
    const scope = {
      stageId, draftId: draft.id, draftRevision: draft.revision,
      expiresAt: Math.min(stage.closesAt, owner.endsAt, clock() + 24 * 60 * 60 * 1000),
    };
    return {
      text: 'Ваш ответ для подтверждения:\n\n' + draft.text +
        '\n\nПосле подтверждения изменить ответ или отправить другой в рамках этого этапа будет невозможно.',
      buttons: [
        button(participantId, eventId, 'submission-confirm', 'Подтвердить', scope),
        button(participantId, eventId, 'submission-rewrite', 'Переписать', scope),
        ...buttons,
      ],
    };
  }
  function currentEvent() {
    events.reconcile();
    const available = events.list().filter((owner) => owner.state !== 'draft');
    return available.find((owner) => ['announced', 'active', 'finalizing'].includes(owner.state))
      ?? available.filter((owner) => owner.state === 'completed').sort((a, b) => b.endsAt - a.endsAt)[0];
  }
  function details(participant: Participant, eventId: number, section: 'info' | 'rules' | 'task' | 'status'): OutgoingMessage {
    const state = events.publicState(eventId);
    const member = participants.membership(participant.id, eventId);
    const buttons: Button[] = [
      button(participant.id, eventId, 'info', 'О событии'),
      button(participant.id, eventId, 'rules', 'Правила'),
      button(participant.id, eventId, 'status', 'Прогресс'),
      button(participant.id, eventId, 'subscriptions', 'Подписки'),
    ];
    if (member && !participant.blocked && state.state === 'active') buttons.push(button(participant.id, eventId, 'task', 'Текущее задание'));
    if (state.informationUrl) buttons.push({ kind: 'link', label: 'Подробнее о событии', url: state.informationUrl });
    const introduction = [state.title, state.welcomeMessage, state.description].filter(Boolean).join('\n\n');
    if (section === 'rules') {
      return { text: state.title + '\n\n' + (state.participationRules || 'Правила участия пока не опубликованы.'), buttons };
    }
    if (section === 'status') {
      const statusText = {
        announced: 'Ожидаем начала события.', active: 'Событие активно.',
        finalizing: 'Приём ответов завершён. Готовим результаты.', completed: 'Событие завершено.',
        draft: '',
      }[state.state];
      return {
        text: state.title + '\nЗавершено этапов: ' + state.progress.closed + ' из ' + state.stageCount +
          '\n' + statusText + (state.paused ? '\nСобытие приостановлено.' : ''),
        buttons,
      };
    }
    if (state.paused && ['announced', 'active'].includes(state.state)) {
      return { text: introduction + '\n\nСобытие приостановлено. Участие временно недоступно.', buttons };
    }
    if (state.state === 'finalizing') {
      return { text: introduction + '\n\nПриём ответов завершён. Готовим результаты.', buttons };
    }
    if (state.state === 'completed') {
      return { text: introduction + '\n\nСобытие завершено.', buttons };
    }
    if (!member) {
      if (!participant.blocked) buttons.push(button(participant.id, eventId, 'join', 'Подтверждаю участие'));
      return {
        text: introduction + '\n\nПравила участия\n' + (state.participationRules || 'Правила участия пока не опубликованы.') +
          '\n\nПри подтверждении участия включатся уведомления этого события. Их можно отключить в подписках.' +
          (participant.blocked ? '\nУчастие временно недоступно. Обратитесь к администратору.' : ''),
        buttons,
      };
    }
    if (state.state === 'announced') {
      return { text: introduction + '\n\nВы участвуете. Ожидаем начала события.', buttons };
    }
    if (participant.blocked) {
      return { text: 'Участие временно недоступно. Обратитесь к администратору.', buttons };
    }
    if (section === 'task' || section === 'info') {
      if (!state.acceptingAnswers || !state.currentStage) {
        return { text: state.title + '\nСейчас нет открытого задания.', buttons };
      }
      const stage = state.currentStage;
      const ends = new Intl.DateTimeFormat('ru', {
        timeZone: state.timezone, dateStyle: 'medium', timeStyle: 'short',
      }).format(new Date(stage.closesAt));
      const preview = answerPreview(participant.id, eventId, stage.id, buttons);
      return {
        text: [stage.title, stage.description, stage.task,
          stage.example ? 'Пример ответа: ' + stage.example : '',
          'Лимит ответа: ' + stage.maxLength + ' символов.',
          'Задание открыто до ' + ends + ' (' + state.timezone + ').',
          preview?.text ?? 'Отправьте ответ текстовым сообщением.'].filter(Boolean).join('\n\n'),
        buttons: preview?.buttons ?? buttons,
      };
    }
    return { text: introduction, buttons };
  }
  function subscriptions(participantId: number, eventId: number | null): OutgoingMessage {
    const participant = participants.participant(participantId);
    const buttons: Button[] = [
      button(participantId, null, participant.announcements ? 'announcements-off' : 'announcements-on',
        participant.announcements ? 'Отключить анонсы' : 'Подписаться на анонсы'),
    ];
    let text = 'Анонсы будущих событий: ' + (participant.announcements ? 'включены' : 'выключены');
    if (eventId !== null) {
      const owner = events.publicState(eventId);
      const member = participants.membership(participantId, eventId);
      if (member) {
        text += '\nУведомления «' + owner.title + '»: ' + (member.notifications ? 'включены' : 'выключены');
        buttons.push(button(participantId, eventId, member.notifications ? 'notifications-off' : 'notifications-on',
          member.notifications ? 'Отключить уведомления события' : 'Включить уведомления события'));
      }
      buttons.push(button(participantId, eventId, 'info', 'К событию'));
    }
    for (const member of participants.memberships(participantId)) {
      if (member.eventId !== eventId) buttons.push(button(participantId, member.eventId, 'subscriptions', member.title));
    }
    return { text, buttons };
  }
  function execute(participantId: number, action: Action, eventId: number | null, tokenHash?: string): OutgoingMessage {
    if (action === 'submission-confirm' || action === 'submission-rewrite') {
      if (!tokenHash) throw new LifecycleError('Некорректное действие подтверждения.');
      if (action === 'submission-confirm') {
        answers.confirm(participantId, tokenHash);
        return { text: 'Ответ принят. Лимит текущего этапа исчерпан. Изменить ответ или отправить другой уже нельзя.' };
      }
      answers.rewrite(participantId, tokenHash);
      return { text: 'Предыдущее подтверждение отменено. Отправьте новый текст ответа.' };
    }
    if (action === 'announcements-on' || action === 'announcements-off') {
      participants.setAnnouncements(participantId, action === 'announcements-on');
      return subscriptions(participantId, null);
    }
    if (action === 'subscriptions') return subscriptions(participantId, eventId);
    if (eventId === null) throw new LifecycleError('Действие должно быть связано с событием');
    // Resolve the original event, even when a different event is now current.
    events.publicState(eventId);
    if (action === 'notifications-on' || action === 'notifications-off') {
      participants.setNotifications(participantId, eventId, action === 'notifications-on');
      return subscriptions(participantId, eventId);
    }
    if (action === 'join') participants.join(participantId, eventId);
    if (action === 'task') participants.eligible(participantId);
    return details(participants.participant(participantId), eventId, action === 'join' ? 'info' : action);
  }

  return {
    sendToParticipant: send,
    async receive(transportId: string, interaction: IncomingInteraction) {
      if (!interaction || typeof interaction.conversationId !== 'string' || !interaction.conversationId.trim() ||
          interaction.conversationId.length > 256) throw new LifecycleError('Некорректный адрес диалога');
      const participant = participants.register(transportId, interaction.userId, interaction.displayName);
      let response: OutgoingMessage;
      try {
        answers.cleanup();
        db.delete(botActions).where(lte(botActions.expiresAt, clock())).run();
        if (interaction.kind === 'action') {
          const params = interaction.params;
          if (!params || typeof params !== 'object' || Array.isArray(params) ||
              Object.keys(params).length !== 1 || !('token' in params) ||
              typeof params.token !== 'string' || !/^[a-f0-9]{48}$/.test(params.token) ||
              !actions.includes(interaction.actionId as Action)) {
            throw new LifecycleError('Некорректное действие. Откройте меню заново.');
          }
          events.reconcile();
          response = db.transaction(() => {
            const action = db.select().from(botActions).where(and(
              eq(botActions.tokenHash, hash(params.token as string)), eq(botActions.participantId, participant.id),
              eq(botActions.action, interaction.actionId),
            )).get();
            if (!action || action.expiresAt <= clock()) throw new LifecycleError('Кнопка устарела или принадлежит другому участнику. Откройте меню заново.');
            let result = execute(participant.id, action.action as Action, action.eventId, action.tokenHash);
            if (action.action === 'submission-confirm' && action.stageId !== null && interaction.messageId) {
              const confirmed = answers.ownSubmission(participant.id, action.stageId)!;
              result = { text: 'Ваш подтверждённый ответ:\n\n' + confirmed.text + '\n\nОтвет принят. Лимит этапа исчерпан.', replaceMessageId: interaction.messageId };
            }
            db.delete(botActions).where(eq(botActions.tokenHash, action.tokenHash)).run();
            return result;
          }, { behavior: 'immediate' });
        } else {
          if (interaction.kind !== undefined && interaction.kind !== 'text' && interaction.kind !== 'command') {
            throw new LifecycleError('Неизвестный формат взаимодействия');
          }
          if (interaction.kind === 'command' && (typeof interaction.command !== 'string' || interaction.command.length > 64)) {
            throw new LifecycleError('Некорректная команда');
          }
          if ((interaction.kind === undefined || interaction.kind === 'text') &&
              (typeof interaction.text !== 'string')) {
            throw new LifecycleError('Некорректное сообщение');
          }
          const rawCommand = interaction.kind === 'command' ? interaction.command.replace(/^\//, '') : 'start';
          const command = ({ progress: 'status', settings: 'subscriptions', help: 'rules' } as Record<string, string>)[rawCommand] ?? rawCommand;
          if (interaction.kind === 'command' && (!Array.isArray(interaction.args ?? []) || (interaction.args?.length ?? 0) > 1)) {
            throw new LifecycleError('Укажите один ID события');
          }
          let eventId: number | null = currentEvent()?.id ?? null;
          if (interaction.kind === 'command' && interaction.args?.length) {
            const value = interaction.args[0];
            if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
              throw new LifecycleError('Некорректный ID события');
            }
            eventId = Number(value);
          }
          if (interaction.kind !== 'command' && eventId !== null && events.event(eventId).state === 'active') {
            participants.eligible(participant.id);
            if (!participants.membership(participant.id, eventId)) throw new LifecycleError('Сначала вступите в событие.');
            const stage = events.publicState(eventId).currentStage;
            if (!stage) throw new LifecycleError('Сейчас нет открытого задания.');
            await answers.prepare(participant.id, stage.id, interaction.text);
            const preview = answerPreview(participant.id, eventId, stage.id);
            if (!preview) throw new LifecycleError('Черновик больше недоступен. Откройте текущее задание.');
            response = preview;
          }
          else if (command === 'results') {
            if (eventId === null) response = { text: 'Сейчас нет доступного события.' };
            else {
              const state = events.publicState(eventId);
              const url = publicEventUrl(state.slug);
              response = { text: state.title + '\n\n' + (state.publishedResults.map(result => result.full.title + '\n' + result.short).join('\n\n') || 'Опубликованных результатов пока нет.'),
                ...(url ? { buttons: [{ kind: 'link' as const, label: 'Полные результаты на сайте', url }] } : {}) };
            }
          }
          else if (command === 'subscriptions') response = subscriptions(participant.id, eventId);
          else if (!['start', 'event', 'rules', 'task', 'status'].includes(command)) {
            response = { text: 'Доступные команды: /start, /task, /progress, /results, /settings, /help.' };
          } else if (eventId === null) {
            response = { text: 'Сейчас нет доступного события.', buttons: [button(participant.id, null, 'subscriptions', 'Подписки')] };
          } else response = execute(participant.id, command === 'start' || command === 'event' ? 'info' : command as Action, eventId);
        }
      } catch (error) {
        if (!(error instanceof LifecycleError)) throw error;
        response = { text: error.message };
      }
      await send(participant.id, response, interaction.conversationId);
    },
  };
}
