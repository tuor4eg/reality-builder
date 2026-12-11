export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export interface ConnectionSettings {
  enabled: boolean;
  baseUrl: string;
  timeoutMs: number;
  retries: number;
  maxConcurrent: number;
  maxQueue: number;
  dailyLimit: number;
}
export interface TaskProfile {
  model: string;
  systemPrompt: string;
  temperature: number | null;
  topP: number | null;
  maxOutputTokens: number;
  responseFormat: JsonObject | null;
  extraParameters: JsonObject;
}
export interface ModerationSettings {
  enabled: boolean;
  checksPerParticipantStage: number;
  rejectionsPerParticipantStage: number;
  rejectedRetentionDays: number;
}
export const profileNames = ['moderation', 'aggregation', 'stage_generation', 'event_generation', 'summarization', 'result_review'] as const;
export type ProfileName = (typeof profileNames)[number];
export interface ProcessingSettings {
  reviewMode: 'standard' | 'extended';
  batchTokenBudget: number;
  bytesPerToken: number;
  fullTargetChars: number;
  shortTargetChars: number;
  maxRequests: number;
  maxDepth: number;
  maxAttempts: number;
  coverageRetries: number;
  maxSnapshotBytes: number;
  maxElements: number;
  leaseMs: number;
  pollIntervalMs: number;
  retryDelayMs: number;
}
export interface LlmSettingsInput {
  connection: ConnectionSettings;
  profiles: Record<ProfileName, TaskProfile>;
  processing: ProcessingSettings;
  moderation: ModerationSettings;
}
export interface LlmSnapshot extends LlmSettingsInput {
  revision: number;
  updatedAt: number;
}
