export type ToolExecutionStage =
  | 'INTENT_PARSE'
  | 'ARGUMENT_VALIDATION'
  | 'PRE_EXECUTION_CHECK'
  | 'EXECUTION'
  | 'POST_EXECUTION_VERIFY'
  | 'RESPONSE_FORMATTING'
  | 'UNKNOWN';

export type RootCauseStatus = 'CONFIRMED' | 'PROBABLE' | 'UNKNOWN';

export type TestStatus = 'NOT_TESTED' | 'TESTED_SUCCESS' | 'TESTED_FAILURE';

export interface ToolCallRecord {
  id: string;
  turnId: string;
  sessionId?: string | null;
  workspaceId: string;
  toolName: string;
  toolPurpose: string;
  argumentsJson: string;
  argumentNames: string[];
  argumentValidation: {
    valid: boolean;
    missingRequired: string[];
    extraUnknown: string[];
    validationErrors: string[];
  };
  apiEndpoint?: string | null;
  httpStatus?: number | null;
  httpMethod?: string | null;
  requestPayload?: string | null;
  responseBody?: string | null;
  executionStage: ToolExecutionStage;
  exitCode?: number | null;
  durationMs: number;
  status: 'completed' | 'error';
  result?: string | null;
  errorCode?: string | null;
  errorSubcode?: string | null;
  errorMessage?: string | null;
  errorData?: string | null;
  correlationId: string;
  retryCount: number;
  retryPolicy?: string | null;
  timeoutMs?: number | null;
  createdAt: number;
}

export interface FailurePattern {
  id: string;
  toolName: string;
  executionStage: ToolExecutionStage;
  errorCode: string;
  errorSubcode?: string | null;
  redactedErrorMessage: string;
  errorData?: string | null;
  rootCause: RootCauseStatus;
  rootCauseNote?: string | null;
  evidence: string[];
  correctiveAction: string;
  correctiveActionTested: TestStatus;
  testResultNote?: string | null;
  occurrenceCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  relatedRecordIds: string[];
  preventionNote?: string | null;
}

export interface KnowledgeQuery {
  toolName?: string;
  status?: 'completed' | 'error';
  errorCode?: string | null;
  errorSubcode?: string | null;
  executionStage?: ToolExecutionStage;
  intent?: string;
  limit?: number;
}

export interface KnowledgeSearchResult {
  records: ToolCallRecord[];
  failures: FailurePattern[];
  suggestedPayloads: string[];
  warnings: string[];
}

export interface MetaAdsFailureCase {
  caseId: string;
  summary: string;
  leadFormCreation: 'SUCCESS' | 'FAILED' | 'UNVERIFIED';
  campaignCreation: 'SUCCESS' | 'FAILED' | 'UNVERIFIED';
  adSetCreation: 'SUCCESS' | 'FAILED' | 'UNVERIFIED';
  adAttachment: 'SUCCESS' | 'FAILED' | 'UNVERIFIED';
  currentAdCount: number;
  shapes: {
    A: { description: string; result: 'SUCCESS' | 'FAILED' | 'UNVERIFIED'; note?: string | null };
    B: { description: string; result: 'SUCCESS' | 'FAILED' | 'UNVERIFIED'; note?: string | null };
    C: { description: string; result: 'SUCCESS' | 'FAILED' | 'UNVERIFIED'; note?: string | null };
  };
  hypothesis: string;
  rootCauseStatus: RootCauseStatus;
  status: 'PROBABLE' | 'CONFIRMED' | 'UNKNOWN';
  nextProposedTest: string;
  authorizationRequired: boolean;
}
