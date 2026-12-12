import { builtinReply } from '../replies/templates.ts';
import { createReplyService } from '../replies/service.ts';
import type { ReplyKey, ReplyVariables } from '../replies/catalog.ts';
import { UserReplyError } from '../replies/error.ts';
import { createImageService } from '../images/service.ts';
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
  const replies = createReplyService(db);
  const r = (key: ReplyKey, eventId: number | null, variables: ReplyVariables = {}) => replies.render(key, eventId, variables);
  const images = createImageService(db, clock);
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
      text: r('answer.confirmed_preview', eventId, { answer: confirmed.text, excluded: confirmed.status === 'excluded' ? r('answer.excluded', eventId) : '' }),
      buttons,
    };
    const draft = answers.draft(participantId, stageId);
    if (!draft) return null;
    if (!draft.text) return { text: r('answer.new_text', eventId), buttons };
    const stage = events.stage(stageId);
    const owner = events.event(eventId);
    const scope = {
      stageId, draftId: draft.id, draftRevision: draft.revision,
      expiresAt: Math.min(stage.closesAt, owner.endsAt, clock() + 24 * 60 * 60 * 1000),
    };
    return {
      text: r('answer.preview', eventId, { answer: draft.text }),
      buttons: [
        button(participantId, eventId, 'submission-confirm', r('button.confirm', eventId), scope),
        button(participantId, eventId, 'submission-rewrite', r('button.rewrite', eventId), scope),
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
      button(participant.id, eventId, 'info', r('button.info', eventId)),
      button(participant.id, eventId, 'rules', r('button.rules', eventId)),
      button(participant.id, eventId, 'status', r('button.status', eventId)),
      button(participant.id, eventId, 'subscriptions', r('button.subscriptions', eventId)),
    ];
    if (member && !participant.blocked && state.state === 'active') buttons.push(button(participant.id, eventId, 'task', r('button.task', eventId)));
    if (state.informationUrl) buttons.push({ kind: 'link', label: r('button.information', eventId), url: state.informationUrl });
    const introduction = r('event.introduction', eventId, { content: [state.title, state.welcomeMessage, state.description].filter(Boolean).join('\n\n') });
    if (section === 'rules') {
      return { text: r('event.rules', eventId, { title: state.title, rules: state.participationRules || r('event.rules_missing', eventId) }), buttons };
    }
    if (section === 'status') {
      const statusText = {
        announced: r('event.state.announced', eventId), active: r('event.state.active', eventId),
        finalizing: r('event.state.finalizing', eventId), completed: r('event.state.completed', eventId),
        draft: '',
      }[state.state];
      return {
        text: r('event.status', eventId, { title: state.title, closed: state.progress.closed, total: state.stageCount, status: statusText, paused: state.paused ? r('event.state.paused', eventId) : '' }),
        buttons,
      };
    }
    if (state.paused && ['announced', 'active'].includes(state.state)) {
      return { text: r('event.paused', eventId, { introduction }), buttons };
    }
    if (state.state === 'finalizing') {
      return { text: r('event.finalizing', eventId, { introduction, status: r('event.state.finalizing', eventId) }), buttons };
    }
    if (state.state === 'completed') {
      return { text: r('event.completed', eventId, { introduction, status: r('event.state.completed', eventId) }), buttons };
    }
    if (!member) {
      if (!participant.blocked) buttons.push(button(participant.id, eventId, 'join', r('button.join', eventId)));
      return {
        text: r('event.invitation', eventId, { introduction, rules: state.participationRules || r('event.rules_missing', eventId), blocked: participant.blocked ? '\n' + r('error.blocked', eventId) : '' }),
        buttons,
      };
    }
    if (state.state === 'announced') {
      return { text: r('event.joined_waiting', eventId, { introduction }), buttons };
    }
    if (participant.blocked) {
      return { text: r('error.blocked', eventId), buttons };
    }
    if (section === 'task' && member && !participant.blocked && state.state === 'active' && !state.paused &&
        (!state.acceptingAnswers || !state.currentStage)) {
      return stageClosedNotice(participant, eventId);
    }
    if (section === 'task' || section === 'info') {
      if (!state.acceptingAnswers || !state.currentStage) {
        return { text: r('event.no_task', eventId, { title: state.title }), buttons };
      }
      const stage = state.currentStage;
      const ends = new Intl.DateTimeFormat('ru', {
        timeZone: state.timezone, dateStyle: 'medium', timeStyle: 'short',
      }).format(new Date(stage.closesAt));
      const preview = answerPreview(participant.id, eventId, stage.id, buttons);
      return {
        text: r('stage.task', eventId, { content: [stage.title, stage.description, stage.task,
          stage.example ? r('stage.example', eventId, { example: stage.example }) : '',
          r('stage.limit', eventId, { maximum: stage.maxLength }),
          r('stage.deadline', eventId, { deadline: ends, timezone: state.timezone }),
          preview?.text ?? r('answer.prompt', eventId)].filter(Boolean).join('\n\n') }),
        buttons: preview?.buttons ?? buttons,
      };
    }
    return { text: introduction, buttons };
  }
  function stageClosedNotice(participant: Participant, eventId: number): OutgoingMessage {
    const state = events.publicState(eventId);
    const menu: Button[] = [
      button(participant.id, eventId, 'status', r('button.status', eventId)),
      button(participant.id, eventId, 'subscriptions', r('button.subscriptions', eventId)),
    ];
    const opened = (ms: number) => new Intl.DateTimeFormat('ru', {
      timeZone: state.timezone, dateStyle: 'medium', timeStyle: 'short',
    }).format(new Date(ms));
    if (state.state === 'completed') {
      return { text: r('closed.completed', eventId, { title: state.title }), buttons: menu };
    }
    if (state.state === 'finalizing') {
      return { text: r('closed.finalizing', eventId, { title: state.title }), buttons: menu };
    }
    if (state.paused) {
      return { text: r('closed.paused', eventId, { title: state.title }), buttons: menu };
    }
    if (state.acceptingAnswers && state.currentStage) {
      return {
        text: r('closed.next_open', eventId, { title: state.title, stageTitle: state.currentStage.title }),
        buttons: [button(participant.id, eventId, 'task', r('button.task', eventId)), ...menu],
      };
    }
    if (state.nextOpensAt) {
      return {
        text: r('closed.next_scheduled', eventId, { title: state.title, opensAt: opened(state.nextOpensAt), timezone: state.timezone }),
        buttons: menu,
      };
    }
    return { text: r('closed.no_next', eventId, { title: state.title }), buttons: menu };
  }
  function replaceButtons(message: OutgoingMessage, messageId?: string): OutgoingMessage {
    return messageId ? { ...message, replaceMessageId: messageId } : message;
  }
  function submissionsClosed(eventId: number, stageId: number | null) {
    const owner = events.event(eventId);
    if (owner.paused) return false;
    if (owner.state === 'finalizing' || owner.state === 'completed') return true;
    if (stageId !== null) {
      const stage = events.stage(stageId);
      if (stage.state !== 'open' || clock() >= stage.closesAt) return true;
    }
    return owner.state === 'active' && !events.publicState(eventId).acceptingAnswers;
  }
  function subscriptions(participantId: number, eventId: number | null): OutgoingMessage {
    const replyScope = eventId ?? currentEvent()?.id ?? null;
    const participant = participants.participant(participantId);
    const buttons: Button[] = [
      button(participantId, null, participant.announcements ? 'announcements-off' : 'announcements-on',
        participant.announcements ? r('button.announcements_off', replyScope) : r('button.announcements_on', replyScope)),
    ];
    let text = r('subscriptions.announcements', replyScope, { state: r(participant.announcements ? 'subscriptions.enabled' : 'subscriptions.disabled', replyScope) });
    if (eventId !== null) {
      const owner = events.publicState(eventId);
      const member = participants.membership(participantId, eventId);
      if (member) {
        text += r('subscriptions.event', eventId, { title: owner.title, state: r(member.notifications ? 'subscriptions.enabled' : 'subscriptions.disabled', replyScope) });
        buttons.push(button(participantId, eventId, member.notifications ? 'notifications-off' : 'notifications-on',
          member.notifications ? r('button.notifications_off', eventId) : r('button.notifications_on', eventId)));
      }
      buttons.push(button(participantId, eventId, 'info', r('button.back', eventId)));
    }
    for (const member of participants.memberships(participantId)) {
      if (member.eventId !== eventId) buttons.push(button(participantId, member.eventId, 'subscriptions', member.title));
    }
    return { text, buttons };
  }
  function execute(participantId: number, action: Action, eventId: number | null, tokenHash?: string): OutgoingMessage {
    if (action === 'submission-confirm' || action === 'submission-rewrite') {
      if (!tokenHash) throw new UserReplyError('error.confirmation_invalid');
      if (action === 'submission-confirm') {
        answers.confirm(participantId, tokenHash);
        return { text: r('answer.accepted', eventId) };
      }
      answers.rewrite(participantId, tokenHash);
      return { text: r('answer.rewrite', eventId) };
    }
    if (action === 'announcements-on' || action === 'announcements-off') {
      participants.setAnnouncements(participantId, action === 'announcements-on');
      return subscriptions(participantId, null);
    }
    if (action === 'subscriptions') return subscriptions(participantId, eventId);
    if (eventId === null) throw new UserReplyError('error.action_event');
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
      let replyEventId: number | null = null;
      const publicContext = (id: number | null) => events.list().some((event) => event.id === id && event.state !== 'draft') ? id : null;
      try {
        answers.cleanup();
        replyEventId = currentEvent()?.id ?? null;
        if (interaction.kind === 'action') {
          const params = interaction.params;
          if (!params || typeof params !== 'object' || Array.isArray(params) ||
              Object.keys(params).length !== 1 || !('token' in params) ||
              typeof params.token !== 'string' || !/^[a-f0-9]{48}$/.test(params.token) ||
              !actions.includes(interaction.actionId as Action)) {
            throw new UserReplyError('error.action_invalid');
          }
          events.reconcile();
          const messageId = interaction.messageId;
          const spent = () => r('error.action_expired', replyEventId);
          const outcome = db.transaction(() => {
            const action = db.select().from(botActions).where(and(
              eq(botActions.tokenHash, hash(params.token as string)), eq(botActions.participantId, participant.id),
              eq(botActions.action, interaction.actionId),
            )).get();
            // Read the pressed token before dropping every expired row, so a closed stage can be explained.
            db.delete(botActions).where(lte(botActions.expiresAt, clock())).run();
            const explainedEvent = action?.eventId ?? currentEvent()?.id ?? null;
            replyEventId = publicContext(explainedEvent);
            const closedStages = explainedEvent ? events.listStages(explainedEvent).filter((stage) => stage.state === 'closed' || clock() >= stage.closesAt) : [];
            const stageClosed = Boolean(explainedEvent && (action
              ? submissionsClosed(explainedEvent, action.stageId)
              : closedStages.length > 0));
            if (!action || action.expiresAt <= clock()) {
              // A saved confirmation already replaced its preview. A repeated press must not overwrite that text.
              if (!action && explainedEvent && events.listStages(explainedEvent).some((stage) => answers.ownSubmission(participant.id, stage.id))) {
                return { message: { text: r('error.action_after_confirmation', replyEventId) } };
              }
              if (stageClosed && explainedEvent) return { closedEventId: explainedEvent };
              return { message: replaceButtons({ text: spent() }, messageId) };
            }
            try {
              let result = execute(participant.id, action.action as Action, action.eventId, action.tokenHash);
              if (action.action === 'submission-confirm' && action.stageId !== null && messageId) {
                const confirmed = answers.ownSubmission(participant.id, action.stageId);
                if (!confirmed) throw new UserReplyError('error.answer_missing');
                result = { text: r('answer.accepted_preview', action.eventId, { answer: confirmed.text }), replaceMessageId: messageId };
              } else if (messageId && action.eventId && action.action === 'task' && submissionsClosed(action.eventId, action.stageId)) {
                result = replaceButtons(result, messageId);
              }
              db.delete(botActions).where(eq(botActions.tokenHash, action.tokenHash)).run();
              return { message: result };
            } catch (error) {
              if (error instanceof LifecycleError && action.eventId && submissionsClosed(action.eventId, action.stageId) &&
                  error.message === builtinReply('error.answer_unavailable')) {
                db.delete(botActions).where(eq(botActions.tokenHash, action.tokenHash)).run();
                return { closedEventId: action.eventId };
              }
              throw error;
            }
          }, { behavior: 'immediate' });
          response = outcome.closedEventId !== undefined
            ? replaceButtons(stageClosedNotice(participant, outcome.closedEventId), messageId)
            : outcome.message;
        } else {
          if (interaction.kind !== undefined && interaction.kind !== 'text' && interaction.kind !== 'command') {
            throw new UserReplyError('error.interaction_invalid');
          }
          if (interaction.kind === 'command' && (typeof interaction.command !== 'string' || interaction.command.length > 64)) {
            throw new UserReplyError('error.command_invalid');
          }
          if ((interaction.kind === undefined || interaction.kind === 'text') &&
              (typeof interaction.text !== 'string')) {
            throw new UserReplyError('error.message_invalid');
          }
          const rawCommand = interaction.kind === 'command' ? interaction.command.replace(/^\//, '') : 'start';
          const command = ({ progress: 'status', settings: 'subscriptions', help: 'rules' } as Record<string, string>)[rawCommand] ?? rawCommand;
          if (interaction.kind === 'command' && (!Array.isArray(interaction.args ?? []) || (interaction.args?.length ?? 0) > 1)) {
            throw new UserReplyError('error.event_argument_count');
          }
          let eventId: number | null = currentEvent()?.id ?? null;
          if (interaction.kind === 'command' && interaction.args?.length) {
            const value = interaction.args[0];
            if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
              throw new UserReplyError('error.event_argument_invalid');
            }
            eventId = Number(value);
          }
          replyEventId = publicContext(eventId);
          if (interaction.kind !== 'command' && eventId !== null &&
              ['active', 'finalizing', 'completed'].includes(events.event(eventId).state)) {
            const owner = events.event(eventId);
            if (owner.state === 'active') {
              participants.eligible(participant.id);
              if (!participants.membership(participant.id, eventId)) throw new UserReplyError('error.join_first');
            }
            const state = events.publicState(eventId);
            if (owner.state !== 'active' || !state.acceptingAnswers || !state.currentStage) {
              response = stageClosedNotice(participant, eventId);
            } else {
              await answers.prepare(participant.id, state.currentStage.id, interaction.text);
              const preview = answerPreview(participant.id, eventId, state.currentStage.id);
              if (!preview) throw new UserReplyError('error.draft_missing');
              response = preview;
            }
          }
          else if (command === 'results') {
            if (eventId === null) response = { text: r('event.none', null) };
            else {
              const state = events.publicState(eventId);
              const url = publicEventUrl(state.slug);
              response = { text: r('event.results', eventId, { title: state.title, results: state.publishedResults.map(result => result.full.title + '\n' + result.short).join('\n\n') || r('event.results_missing', eventId) }),
                ...(url ? { buttons: [{ kind: 'link' as const, label: r('button.results', eventId), url }] } : {}) };
            }
          }
          else if (command === 'subscriptions') response = subscriptions(participant.id, eventId);
          else if (!['start', 'event', 'rules', 'task', 'status'].includes(command)) {
            response = { text: r('menu.help', replyEventId) };
          } else if (eventId === null) {
            response = { text: r('event.none', null), buttons: [button(participant.id, null, 'subscriptions', r('button.subscriptions', eventId))] };
          } else {
            response = execute(participant.id, command === 'start' || command === 'event' ? 'info' : command as Action, eventId);
            if (interaction.kind === 'command' && command === 'start') {
              const imageId = events.event(eventId).imageId;
              const image = imageId ? images.get(imageId) : null;
              if (image) response = { ...response, image: { data: image.data, mimeType: image.mimeType } };
            }
          }
        }
      } catch (error) {
        if (!(error instanceof LifecycleError)) throw error;
        const messageId = interaction.kind === 'action' ? interaction.messageId : undefined;
        const eventId = currentEvent()?.id ?? null;
        if (error.message === builtinReply('error.answer_unavailable') && eventId !== null && !events.event(eventId).paused) {
          response = replaceButtons(stageClosedNotice(participant, eventId), messageId);
        } else response = replaceButtons({ text: error instanceof UserReplyError ? r(error.replyKey, replyEventId, error.variables) : r('error.other', replyEventId, { message: error.message }) }, messageId);
      }
      await send(participant.id, { ...response, additionalActionsText: r('menu.additional_actions', replyEventId), commandMenu: replies.menu(replyEventId) }, interaction.conversationId);
    },
  };
}
