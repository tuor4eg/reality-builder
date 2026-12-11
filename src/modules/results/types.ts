import type { LlmSnapshot } from '../llm/types.ts';

export interface SourceAnswer { id: number; text: string }
export interface Meaning { id: string; text: string; sourceIds: number[] }
export interface ResultItem { id: string; text: string; meaningIds: string[] }
export interface ResultPart { title: string; introduction?: string; items: ResultItem[]; conclusion?: string }
export interface FullResult { title: string; parts: ResultPart[] }
export interface TextUnit { id: string; text: string }
export interface EvidenceText { id: string; text: string; sourceIds?: number[] }
export interface EvidenceCitation { evidenceId: string; quote: string }
export interface GroundedClaim { id: string; unitId: string; text: string; quote: string; allowedEvidenceIds?: string[] }
export interface ClaimAssessment {
  claim: GroundedClaim;
  status: 'supported' | 'contradicted' | 'insufficient';
  citations: EvidenceCitation[];
  reason: string;
  editorialNotes: string[];
}
export interface ResultCheck {
  scope?: 'local' | 'global'; kind: string; accepted: boolean; reasons: string[];
  editorialNotes?: string[];
  claimAssessments?: ClaimAssessment[];
}
export interface ResultWork {
  reviewVersion?: number;
  sources: SourceAnswer[];
  sourceHash: string;
  meanings: Meaning[];
  full: FullResult | null;
  short: string;
  checks: ResultCheck[];
  settings: LlmSnapshot;
  context: {
    title: string;
    description: string;
    task: string;
    aggregationInstructions: string;
    generationInstructions: string;
    summarizationInstructions: string;
    reviewInstructions: string;
  };
  reuseMeanings: boolean;
  manualFull: boolean;
  manualShort: boolean;
  progress: { completed: number; total: number };
}
export type ResultState = 'pending' | 'aggregating' | 'generating' | 'reviewing' | 'draft' | 'published' | 'failed';
