import type { ResearchDispatchPeer, ResearchDispatchPeerContext, ResearchMainPeerContext } from './research-dispatch-service.mjs';
import type { VerifiedResearchScope } from './research-session-service.mjs';
import type { ResearchBlackboardEntry, ResearchBlackboardSnapshot, ResearchCommunicationMetadata } from '@blackbelt-technology/pi-dashboard-shared/res-workflow.js';
export interface ResearchCommunicationService {
  handle(input: { body: unknown; principal?: any; expiresAt?: number | null }): Promise<any>;
  tick(): Promise<void>;
  bindDeferredPeerMessages(input: { planId: string; taskId: string; sessionId: string }): Promise<void>;
  expireDeferredPeerMessages(input: { planId: string; taskId: string }): Promise<void>;
  acknowledgeReceipt(sessionId: string, promptId: string): Promise<void>;
  isCompleted(spawnToken: string): boolean;
  listFindings(scope: VerifiedResearchScope): ResearchBlackboardEntry[];
  listForScope(scope: { cwd: string; ownerKey: string; limit?: number }): (ResearchCommunicationMetadata & { id: string; from: string; to: string; kind: string; summary: string; evidence: string[]; createdAt: string })[];
  dispose(): void;
}
export function createResearchCommunicationStore(directory: string): { directory: string; readAll(): any[]; write(row: any): void };
export function createResearchCommunicationService(deps: {
  store: { readAll(): any[]; write(row: any): void };
  authorize(input: any): Promise<any>;
  getSession(id: string): any;
  listSessions(): any[];
  getPeerContext?(sessionId: string, scope?: VerifiedResearchScope): ResearchDispatchPeerContext | null;
  getMainPeerContext?(scope: VerifiedResearchScope & { parent: any }): ResearchMainPeerContext | null;
  getPeerTask?(input: { planId: string; taskId: string }): ResearchDispatchPeer | null;
  notifyParent?(sessionId: string, text: string, promptId: string): boolean | Promise<boolean>;
  principalForSession?(session: any): any;
  releaseSession?(spawnToken: string): void;
  activateSession?(spawnToken: string): void;
  reportAssignment?(input: any): Promise<any>;
  isAssignmentCompleted?(spawnToken: string): boolean;
  childrenPending?(sessionId: string): boolean;
  maxPeerMessages?: number;
  blackboard?: {
    snapshot(scope: VerifiedResearchScope, limit?: number, maxBytes?: number): ResearchBlackboardSnapshot;
    publish(scope: VerifiedResearchScope, author: { sessionId: string; role: string; planId?: string; taskId?: string }, input: unknown): ResearchBlackboardEntry;
    harvest(scope: VerifiedResearchScope, entry: ResearchBlackboardEntry | null): void;
  };
  harvestFinding?(scope: VerifiedResearchScope, entry: ResearchBlackboardEntry | null): void;
  now?(): Date;
}): ResearchCommunicationService;
