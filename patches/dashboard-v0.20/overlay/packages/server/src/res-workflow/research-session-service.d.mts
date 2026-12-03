import type { SpawnStrategy } from '@blackbelt-technology/pi-dashboard-shared/config.js';
import type { ResearchModelTier, ResearchSessionProvenance, ResearchDispatchTask, ResearchSessionStage } from '@blackbelt-technology/pi-dashboard-shared/research-session.js';
export type { ResearchSessionProvenance, ResearchDispatchTask };
export interface ResearchSessionRequest { parentSessionId: string; role: string; task: string; stage: ResearchSessionStage; requestId?: string; tasks?: ResearchDispatchTask[]; readOnly?: true }
export interface UnregisteredResearchSession { requestId: string; spawnToken?: string; parentSessionId: string; rootSessionId: string }
export interface VerifiedResearchScope { cwd: string; charterHash: string; adoptionId: string; ownerKey?: string; tenureId?: string | null }
export interface ResearchSessionTaskContext { dispatchId?: string; taskId?: string; prerequisiteResults?: Array<{ id: string }> }
export interface ResearchSessionWorkflowContext {
  peers?: Array<{ planId: string | null; taskId: string | null; sessionId: string | null; role: string; state: string }>;
  entries?: Array<{ title: string; summary: string }>;
}
export interface ResearchModelPolicy {
  roles?: Record<string, { tier?: string; model?: string }>;
  tiers?: Record<string, { models?: string[] }>;
}
export interface CreateResearchSessionServiceDeps {
  getSession(id: string): any;
  listSessions(): any[];
  verifyParent(input: { parent: any; principal?: { iss: string; sub: string } | null; expiresAt?: number | null }): Promise<{ charterHash: string; adoptionId: string; cwd?: string; ownerKey?: string }>;
  prepareSpawn(cwd: string, identity: { principal: { iss: string; sub: string } | null; expiresAt: number | null; write: true }, verified: { ownerKey?: string; researchSession: ResearchSessionProvenance }): Promise<object>;
  pendingPluginRefRegistry: { file(token: string, ref: unknown, ownerId: string): boolean; remove(token: string): void };
  pendingPrincipalOwnerRegistry: { file(token: string, owner: { iss: string; sub: string }): boolean; remove(token: string): void };
  initialPrompts: { enqueue(cwd: string, prompt: string, spawnToken: string): boolean; remove?(cwd: string, spawnToken: string): boolean | void };
  spawn(cwd: string, options: { spawnToken: string; strategy?: SpawnStrategy; model?: string }): Promise<{ success: boolean }>;
  researchLoopRoot?: string;
  getWorkflowContext?(scope: VerifiedResearchScope, taskContext?: ResearchSessionTaskContext): ResearchSessionWorkflowContext;
  beforeSpawn?(input: { parent: any; verified: { cwd: string; charterHash: string; adoptionId: string; ownerKey?: string }; body: ResearchSessionRequest }): void | Promise<void>;
  spawnStrategy?(): SpawnStrategy;
  isLocalOperator(principal: unknown): boolean;
  now?(): Date;
  mintToken?(): string;
  maxPerParent?: number;
  maxTotal?: number;
  maxDepth?: number;
  maxDescendants?: number;
  maxResident?: number;
  minAvailableMemory?: number;
  availableMemory?(): number;
  isCompleted?(spawnToken: string): boolean;
  isWaitingCoordinator?(sessionId: string): boolean;
  isRecoveringSession?(session: any): boolean;
  unregisteredReservations?(): UnregisteredResearchSession[];
}
export class ResearchSessionError extends Error { constructor(statusCode: number, code: string); statusCode: number; code: string }
export const RESEARCH_SESSION_LIMITS: Readonly<{ maxPerParent: number; maxTotal: number; maxTaskChars: number; maxRoleChars: number; maxDepth: number; maxResident: number; minAvailableMemory: number }>;
export function validateResearchTasks(tasks: unknown): ResearchDispatchTask[];
export function researchProvenanceOf(row: any): ResearchSessionProvenance | undefined;
export function validateResearchSessionRequest(body: unknown): ResearchSessionRequest;
export function loadResearchModelPolicy(researchLoopRoot?: string): ResearchModelPolicy | null;
export function resolveRoleModel(role: string, modelPolicy: ResearchModelPolicy | null): { model: string; modelTier: ResearchModelTier } | null;
export const RESEARCH_SESSION_INITIAL_PROMPT_BYTES: number;
export function buildResearchSessionInitialPrompt(provenance: ResearchSessionProvenance, taskContext?: ResearchSessionTaskContext, workflowContext?: ResearchSessionWorkflowContext): string;
export function createResearchSessionService(deps: CreateResearchSessionServiceDeps): {
  create(input: { body: unknown; principal?: { iss: string; sub: string } | null; expiresAt?: number | null; taskContext?: ResearchSessionTaskContext }): Promise<Record<string, any>>;
  authorize(input: { sessionId: string; principal?: { iss: string; sub: string } | null; expiresAt?: number | null }): Promise<VerifiedResearchScope & { parent: any }>;
  release(spawnToken: string): Promise<void>;
  activate(spawnToken: string, options?: { allowExited?: boolean; session?: any }): Promise<void>;
};
