import type { ImageService } from '../images/service.ts';
import type { EventResultService } from '../results/event-result.ts';
import type { EventService } from '../events/service.ts';
import type { ParticipantService } from '../participants/service.ts';
import type { SubmissionService } from '../submissions/service.ts';
import type { PublicSettingsService } from './settings.ts';

const labels = { announced: 'Скоро начало', active: 'Идёт событие', finalizing: 'Подводим итоги', completed: 'Событие завершено' };
export function createPublicService(events: EventService, participants: ParticipantService, submissions: SubmissionService, settings: PublicSettingsService, finalResults?: EventResultService, images?: ImageService) {
  return {
    page(slug?: string) {
      events.reconcile();
      const available = events.list().filter((item) => item.state !== 'draft');
      const owner = slug !== undefined ? available.find((item) => item.slug === slug)
        : available.find((item) => item.state !== 'completed') ?? available.sort((a, b) => b.publicationAt - a.publicationAt || b.id - a.id)[0];
      const config = settings.get();
      const path = owner ? '/events/' + encodeURIComponent(owner.slug) : '/';
      const canonical = config.siteUrl ? config.siteUrl + path : path;
      if (!owner) return { notFound: slug !== undefined, event: null, transports: [], refreshSeconds: config.refreshSeconds, canonical, absoluteUrl: config.siteUrl ? canonical : '', title: 'Reality Builder', description: 'Коллективные события и их результаты.' };
      const state = events.publicState(owner.id);
      const final = finalResults?.published(owner.id);
      // Explicit public projection: do not pass database records or processing data to templates.
      const imageUrl = (id: number | null | undefined) => id && images?.publicImage(id) ? "/images/" + id : null;
      const event = {
        imageUrl: imageUrl(owner.imageId),
        final: final ? { imageUrl: imageUrl(owner.finalImageId), result: final.result, statistics: final.statistics, publishedAt: final.publishedAt } : null,
        slug: state.slug, title: state.title, description: state.description,
        state: state.state, stateLabel: state.paused ? 'Событие приостановлено' : labels[state.state as keyof typeof labels],
        paused: state.paused, timezone: state.timezone, progress: state.progress,
        participants: final?.statistics.participants ?? participants.eventCounts(owner.id).joined,
        acceptedAnswers: final?.statistics.acceptedAnswers ?? submissions.eventCounts(owner.id).accepted,
        startsAt: state.startsAt, endsAt: state.endsAt, publicationAt: state.publicationAt,
        acceptingAnswers: state.acceptingAnswers,
        currentStage: state.currentStage && state.state === 'active' ? {
          imageUrl: imageUrl(state.currentStage.imageId), title: state.currentStage.title, task: state.currentStage.task, closesAt: state.currentStage.closesAt,
        } : null,
        results: state.publishedResults.sort((a, b) => a.publishedAt - b.publishedAt || a.stageId - b.stageId).map((result) => ({
          imageUrl: imageUrl(events.stage(result.stageId).imageId), anchor: 'stage-' + result.stageId, title: result.title, full: result.full,
          publishedAt: result.publishedAt, sourceCount: result.sourceCount, meaningCount: result.meaningCount,
        })),
      };
      return {
        notFound: false, event, transports: settings.links().filter((item) => item.enabled).map(({ name, url }) => ({ name, url })),
        refreshSeconds: config.refreshSeconds, canonical, absoluteUrl: config.siteUrl ? canonical : '',
        title: state.title + ' · Reality Builder', description: state.description.trim().slice(0, 200) || 'Прогресс и коллективные результаты события.',
      };
    },
  };
}
export type PublicService = ReturnType<typeof createPublicService>;
