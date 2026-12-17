import {
  recordToolCall,
  findMatchingFailure,
  recordFailurePattern,
  incrementFailureOccurrence,
  searchKnowledge,
  redactErrorMessage,
} from './knowledgeBase';
import type { ToolCallData, WorkspaceProject } from '../types/harness';
import type { FailurePattern, KnowledgeQuery, ToolExecutionStage } from '../types/knowledge';

export interface ToolExecutionContext {
  turnId: string;
  sessionId?: string | null;
  workspaceId: string;
  skillName?: string | null;
}

export interface ToolCallPlan {
  toolName: string;
  toolPurpose: string;
  argumentsJson: string;
  argumentNames: string[];
  requiredArguments: string[];
  apiEndpoint?: string | null;
  httpMethod?: string | null;
  requestPayload?: string | null;
  retryPolicy?: string | null;
  timeoutMs?: number | null;
  executionStage: ToolExecutionStage;
}

export interface ToolCallOutcome {
  record: ToolCallData;
  kbRecordId: string;
  matchedFailure?: FailurePattern | null;
  warnings: string[];
}

const REQUIRED_ARGS: Record<string, string[]> = {
  list_files: ['path'],
  read_file: ['path'],
  write_file: ['path', 'content'],
  delete_file: ['path'],
  run_shell: ['command'],
  spawn_subagent: ['task', 'model'],
};

export function buildToolPlan(
  toolName: string,
  purpose: string,
  argsJson: string,
  stage: ToolExecutionStage,
  opts?: {
    apiEndpoint?: string | null;
    httpMethod?: string | null;
    requestPayload?: string | null;
    retryPolicy?: string | null;
    timeoutMs?: number | null;
  },
): ToolCallPlan {
  let argumentNames: string[] = [];
  try {
    const parsed = JSON.parse(argsJson || '{}');
    argumentNames = Object.keys(parsed);
  } catch {
    argumentNames = [];
  }
  return {
    toolName,
    toolPurpose: purpose,
    argumentsJson: argsJson,
    argumentNames,
    requiredArguments: REQUIRED_ARGS[toolName] || [],
    apiEndpoint: opts?.apiEndpoint ?? null,
    httpMethod: opts?.httpMethod ?? null,
    requestPayload: opts?.requestPayload ?? null,
    retryPolicy: opts?.retryPolicy ?? null,
    timeoutMs: opts?.timeoutMs ?? null,
    executionStage: stage,
  };
}

export async function checkKnownFailuresBeforeCall(
  plan: ToolCallPlan,
  ctx: ToolExecutionContext,
): Promise<{ matchedFailure: FailurePattern | null; warnings: string[] }> {
  const warnings: string[] = [];
  let matchedFailure: FailurePattern | null = null;

  const match = await findMatchingFailure(plan.toolName, undefined, plan.executionStage);
  if (match) {
    matchedFailure = match;
    if (match.rootCause === 'CONFIRMED') {
      warnings.push(
        `BLOCKED: Known confirmed failure for \`${plan.toolName}\` at ${plan.executionStage} (${match.errorCode}). Corrective action: ${match.correctiveAction}`,
      );
    } else if (match.rootCause === 'PROBABLE') {
      warnings.push(
        `CAUTION: Probable failure pattern for \`${plan.toolName}\` at ${plan.executionStage} (${match.errorCode}) — ${match.rootCauseNote || 'root cause not confirmed'}. Corrective action: ${match.correctiveAction}`,
      );
    } else {
      warnings.push(
        `Prior failure seen for \`${plan.toolName}\` at ${plan.executionStage} (${match.errorCode}). Root cause unknown.`,
      );
    }
  }

  return { matchedFailure, warnings };
}

export async function recordToolCallOutcome(
  plan: ToolCallPlan,
  outcome: {
    status: 'completed' | 'error';
    result?: string | null;
    errorCode?: string | null;
    errorSubcode?: string | null;
    errorMessage?: string | null;
    errorData?: string | null;
    exitCode?: number | null;
    apiEndpoint?: string | null;
    httpStatus?: number | null;
    httpMethod?: string | null;
    requestPayload?: string | null;
    responseBody?: string | null;
    durationMs: number;
    retryCount: number;
  },
  ctx: ToolExecutionContext,
): Promise<ToolCallOutcome> {
  const argumentNames = plan.argumentNames;
  let missingRequired: string[] = [];
  let extraUnknown: string[] = [];
  let validationErrors: string[] = [];
  let valid = true;

  for (const req of plan.requiredArguments) {
    if (!argumentNames.includes(req)) {
      missingRequired.push(req);
      valid = false;
    }
  }
  for (const name of argumentNames) {
    if (!plan.requiredArguments.includes(name) && !REQUIRED_ARGS[plan.toolName]?.includes(name)) {
      extraUnknown.push(name);
    }
  }

  const kbRecord = await recordToolCall({
    turnId: ctx.turnId,
    sessionId: ctx.sessionId ?? null,
    workspaceId: ctx.workspaceId,
    toolName: plan.toolName,
    toolPurpose: plan.toolPurpose,
    argumentsJson: plan.argumentsJson,
    argumentNames,
    argumentValidation: {
      valid,
      missingRequired,
      extraUnknown,
      validationErrors,
    },
    apiEndpoint: plan.apiEndpoint ?? outcome.apiEndpoint ?? null,
    httpStatus: outcome.httpStatus ?? null,
    httpMethod: plan.httpMethod ?? outcome.httpMethod ?? null,
    requestPayload: plan.requestPayload ?? outcome.requestPayload ?? null,
    responseBody: outcome.responseBody ?? null,
    executionStage: plan.executionStage,
    exitCode: outcome.exitCode ?? null,
    durationMs: outcome.durationMs,
    status: outcome.status,
    result: outcome.result ?? null,
    errorCode: outcome.errorCode ?? null,
    errorSubcode: outcome.errorSubcode ?? null,
    errorMessage: outcome.errorMessage ? redactErrorMessage(outcome.errorMessage) : null,
    errorData: outcome.errorData ? redactErrorMessage(outcome.errorData) : null,
    correlationId: `${ctx.turnId}:${plan.toolName}`,
    retryCount: outcome.retryCount,
    retryPolicy: plan.retryPolicy ?? null,
    timeoutMs: plan.timeoutMs ?? null,
  });

  const record: ToolCallData = {
    id: kbRecord.id,
    name: plan.toolName,
    argumentsJson: plan.argumentsJson,
    status: outcome.status,
    durationMs: outcome.durationMs,
    result: outcome.result ?? undefined,
  };

  const warnings: string[] = [];

  if (outcome.status === 'error') {
    const errorCode = outcome.errorCode || `EXIT_${outcome.exitCode ?? 'unknown'}`;
    const existing = await findMatchingFailure(plan.toolName, errorCode, plan.executionStage);
    if (existing) {
      await incrementFailureOccurrence(existing.id, kbRecord.id);
    } else {
      await recordFailurePattern({
        toolName: plan.toolName,
        executionStage: plan.executionStage,
        errorCode,
        errorSubcode: outcome.errorSubcode ?? null,
        redactedErrorMessage: outcome.errorMessage ? redactErrorMessage(outcome.errorMessage) : `Tool \`${plan.toolName}\` failed at ${plan.executionStage}`,
        errorData: outcome.errorData ? redactErrorMessage(outcome.errorData) : null,
        rootCause: 'UNKNOWN',
        rootCauseNote: null,
        evidence: [outcome.result || outcome.errorMessage || `Exit code ${outcome.exitCode ?? 'unknown'}`],
        correctiveAction: 'Review the failed tool call payload and retry with corrected arguments.',
        correctiveActionTested: 'NOT_TESTED',
        testResultNote: null,
        relatedRecordIds: [kbRecord.id],
        preventionNote: null,
      });
    }
    warnings.push(`Tool call \`${plan.toolName}\` recorded as failure (${errorCode}).`);
  }

  return { record, kbRecordId: kbRecord.id, matchedFailure: null, warnings };
}

export async function searchKnowledgeBase(query: KnowledgeQuery & { limit?: number }) {
  return searchKnowledge(query);
}

export interface ToolCallExecuteResult {
  status: 'completed' | 'error';
  result?: string | null;
  errorCode?: string | null;
  errorSubcode?: string | null;
  errorMessage?: string | null;
  errorData?: string | null;
  exitCode?: number | null;
  apiEndpoint?: string | null;
  httpStatus?: number | null;
  httpMethod?: string | null;
  requestPayload?: string | null;
  responseBody?: string | null;
  durationMs: number;
  retryCount: number;
}

export interface TrackedToolCallOptions {
  toolName: string;
  toolPurpose: string;
  argumentsJson: string;
  executionStage: ToolExecutionStage;
  requiredArguments?: string[];
  apiEndpoint?: string | null;
  httpMethod?: string | null;
  requestPayload?: string | null;
  retryPolicy?: string | null;
  timeoutMs?: number | null;
  execute: () => Promise<ToolCallExecuteResult>;
}

export async function trackedToolCall(
  opts: TrackedToolCallOptions,
  ctx: ToolExecutionContext,
): Promise<{
  record: ToolCallData;
  kbRecordId: string;
  matchedFailure: FailurePattern | null;
  warnings: string[];
  outcome: ToolCallExecuteResult;
}> {
  const plan = buildToolPlan(
    opts.toolName,
    opts.toolPurpose,
    opts.argumentsJson,
    opts.executionStage,
    {
      apiEndpoint: opts.apiEndpoint,
      httpMethod: opts.httpMethod,
      requestPayload: opts.requestPayload,
      retryPolicy: opts.retryPolicy,
      timeoutMs: opts.timeoutMs,
    },
  );

  // Override required arguments if provided.
  if (opts.requiredArguments) {
    plan.requiredArguments = opts.requiredArguments;
  }

  // 1. Before the call: search knowledge base for matching historical failures.
  const { matchedFailure, warnings } = await checkKnownFailuresBeforeCall(plan, ctx);

  // 2. Execute the tool.
  const start = performance.now();
  let outcome: ToolCallExecuteResult;
  try {
    outcome = await opts.execute();
  } catch (err) {
    outcome = {
      status: 'error' as const,
      errorCode: 'EXCEPTION',
      errorMessage: err instanceof Error ? err.message : 'Unknown tool execution exception',
      errorData: undefined,
      exitCode: 1,
      durationMs: Math.round(performance.now() - start),
      retryCount: 0,
    };
  }
  outcome.durationMs = Math.round(performance.now() - start);

  // 3. After the call: record the result and any failure pattern.
  const { record, kbRecordId, warnings: postWarnings } = await recordToolCallOutcome(
    plan,
    {
      ...outcome,
      durationMs: outcome.durationMs,
      retryCount: outcome.retryCount ?? 0,
    },
    ctx,
  );

  return {
    record,
    kbRecordId,
    matchedFailure,
    warnings: [...warnings, ...postWarnings],
    outcome,
  };
}
