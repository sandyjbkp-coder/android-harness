import type {
  FailurePattern,
  KnowledgeQuery,
  KnowledgeSearchResult,
  MetaAdsFailureCase,
  ToolCallRecord,
  ToolExecutionStage,
  RootCauseStatus,
  TestStatus,
} from '../types/knowledge';

const DB_NAME = 'AndroidHarnessKnowledgeBase';
const DB_VERSION = 1;
const TOOL_CALLS_STORE = 'tool_calls';
const FAILURE_PATTERNS_STORE = 'failure_patterns';
const META_ADS_CASES_STORE = 'meta_ads_cases';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TOOL_CALLS_STORE)) {
        const calls = db.createObjectStore(TOOL_CALLS_STORE, { keyPath: 'id' });
        calls.createIndex('turnId', 'turnId', { unique: false });
        calls.createIndex('sessionId', 'sessionId', { unique: false });
        calls.createIndex('workspaceId', 'workspaceId', { unique: false });
        calls.createIndex('toolName', 'toolName', { unique: false });
        calls.createIndex('status', 'status', { unique: false });
        calls.createIndex('createdAt', 'createdAt', { unique: false });
        calls.createIndex('errorCode', 'errorCode', { unique: false });
        calls.createIndex('executionStage', 'executionStage', { unique: false });
      }
      if (!db.objectStoreNames.contains(FAILURE_PATTERNS_STORE)) {
        const patterns = db.createObjectStore(FAILURE_PATTERNS_STORE, { keyPath: 'id' });
        patterns.createIndex('toolName', 'toolName', { unique: false });
        patterns.createIndex('errorCode', 'errorCode', { unique: false });
        patterns.createIndex('errorSubcode', 'errorSubcode', { unique: false });
        patterns.createIndex('executionStage', 'executionStage', { unique: false });
        patterns.createIndex('rootCause', 'rootCause', { unique: false });
        patterns.createIndex('lastSeenAt', 'lastSeenAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(META_ADS_CASES_STORE)) {
        db.createObjectStore(META_ADS_CASES_STORE, { keyPath: 'caseId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      // Non-fatal; another tab may hold the DB open.
    };
  });
  return dbPromise;
}

export function redactErrorMessage(msg?: string | null): string {
  if (!msg) return '';
  // Redact common token/key patterns so secrets never land in the KB.
  return msg
    .replace(/ghp_[A-Za-z0-9]{3,}/g, '[REDACTED_TOKEN]')
    .replace(/ya29\.[A-Za-z0-9_\-]+/g, '[REDACTED_TOKEN]')
    .replace(/[A-Za-z0-9_\-]{20,}/g, '[REDACTED]')
    .replace(/access_token[=:]\s*\S+/gi, 'access_token=[REDACTED]')
    .replace(/api[_-]?key[=:]\s*\S+/gi, 'api_key=[REDACTED]')
    .replace(/bearer\s+\S+/gi, 'Bearer [REDACTED]');
}

export async function recordToolCall(record: Omit<ToolCallRecord, 'id' | 'createdAt'>): Promise<ToolCallRecord> {
  const db = await openDb();
  const id = `tc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const full: ToolCallRecord = {
    ...record,
    id,
    createdAt: Date.now(),
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([TOOL_CALLS_STORE], 'readwrite');
    tx.objectStore(TOOL_CALLS_STORE).add(full);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return full;
}

export async function getToolCall(id: string): Promise<ToolCallRecord | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([TOOL_CALLS_STORE], 'readonly');
    const req = tx.objectStore(TOOL_CALLS_STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function listToolCalls(query: KnowledgeQuery & { limit?: number } = {}): Promise<ToolCallRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([TOOL_CALLS_STORE], 'readonly');
    const store = tx.objectStore(TOOL_CALLS_STORE);
    let index: IDBIndex;
    if (query.toolName) {
      index = store.index('toolName');
    } else if (query.status) {
      index = store.index('status');
    } else {
      index = store.index('createdAt');
    }
    const results: ToolCallRecord[] = [];
    const cursorReq = index.openCursor(IDBKeyRange.only(query.toolName || query.status as never));
    cursorReq.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest).result;
      if (!cursor) {
        resolve(results.slice(0, query.limit));
        return;
      }
      results.push(cursor.value);
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
}

export async function recordFailurePattern(pattern: Omit<FailurePattern, 'id' | 'firstSeenAt' | 'lastSeenAt' | 'occurrenceCount'>): Promise<FailurePattern> {
  const db = await openDb();
  const id = `fp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now();
  const full: FailurePattern = {
    ...pattern,
    id,
    firstSeenAt: now,
    lastSeenAt: now,
    occurrenceCount: 1,
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([FAILURE_PATTERNS_STORE], 'readwrite');
    tx.objectStore(FAILURE_PATTERNS_STORE).add(full);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return full;
}

export async function findMatchingFailure(
  toolName: string,
  errorCode?: string | null,
  executionStage?: ToolExecutionStage,
): Promise<FailurePattern | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([FAILURE_PATTERNS_STORE], 'readonly');
    const store = tx.objectStore(FAILURE_PATTERNS_STORE);
    const matches: FailurePattern[] = [];
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest).result;
      if (!cursor) {
        matches.sort((a, b) => b.occurrenceCount - a.occurrenceCount || b.lastSeenAt - a.lastSeenAt);
        resolve(matches[0] || null);
        return;
      }
      const p = cursor.value as FailurePattern;
      if (p.toolName !== toolName) {
        cursor.continue();
        return;
      }
      if (errorCode && p.errorCode !== errorCode) {
        cursor.continue();
        return;
      }
      if (executionStage && p.executionStage !== executionStage) {
        cursor.continue();
        return;
      }
      matches.push(p);
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
}

export async function incrementFailureOccurrence(
  patternId: string,
  recordId: string,
): Promise<FailurePattern | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([FAILURE_PATTERNS_STORE], 'readwrite');
    const store = tx.objectStore(FAILURE_PATTERNS_STORE);
    const getReq = store.get(patternId);
    getReq.onsuccess = () => {
      const p = getReq.result as FailurePattern | undefined;
      if (!p) {
        resolve(null);
        return;
      }
      const updated: FailurePattern = {
        ...p,
        occurrenceCount: p.occurrenceCount + 1,
        lastSeenAt: Date.now(),
        relatedRecordIds: [...new Set([...p.relatedRecordIds, recordId])],
      };
      const putReq = store.put(updated);
      putReq.onsuccess = () => resolve(updated);
      putReq.onerror = () => reject(putReq.error);
    };
    getReq.onerror = () => reject(getReq.error);
  });
}

export async function listFailurePatterns(query: KnowledgeQuery = {}): Promise<FailurePattern[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([FAILURE_PATTERNS_STORE], 'readonly');
    const store = tx.objectStore(FAILURE_PATTERNS_STORE);
    const results: FailurePattern[] = [];
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest).result;
      if (!cursor) {
        resolve(results.slice(0, query.limit));
        return;
      }
      const p = cursor.value as FailurePattern;
      if (query.toolName && p.toolName !== query.toolName) {
        cursor.continue();
        return;
      }
      if (query.errorCode && p.errorCode !== query.errorCode) {
        cursor.continue();
        return;
      }
      if (query.errorSubcode && p.errorSubcode !== query.errorSubcode) {
        cursor.continue();
        return;
      }
      if (query.executionStage && p.executionStage !== query.executionStage) {
        cursor.continue();
        return;
      }
      results.push(p);
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
}

export async function updateFailurePattern(
  id: string,
  patch: Partial<FailurePattern>,
): Promise<FailurePattern | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([FAILURE_PATTERNS_STORE], 'readwrite');
    const store = tx.objectStore(FAILURE_PATTERNS_STORE);
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      const p = getReq.result as FailurePattern | undefined;
      if (!p) {
        resolve(null);
        return;
      }
      const updated: FailurePattern = { ...p, ...patch };
      const putReq = store.put(updated);
      putReq.onsuccess = () => resolve(updated);
      putReq.onerror = () => reject(putReq.error);
    };
    getReq.onerror = () => reject(getReq.error);
  });
}

export async function searchKnowledge(query: KnowledgeQuery): Promise<KnowledgeSearchResult> {
  const db = await openDb();
  const records: ToolCallRecord[] = [];
  const failures: FailurePattern[] = [];
  const warnings: string[] = [];
  const suggestedPayloads: string[] = [];

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([TOOL_CALLS_STORE, FAILURE_PATTERNS_STORE], 'readonly');
    let completed = 0;
    const done = () => {
      completed += 1;
      if (completed === 2) resolve();
    };
    const callCursor = tx.objectStore(TOOL_CALLS_STORE).openCursor();
    callCursor.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest).result;
      if (!cursor) { done(); return; }
      const r = cursor.value as ToolCallRecord;
      if (query.toolName && r.toolName !== query.toolName) { cursor.continue(); return; }
      if (query.status && r.status !== query.status) { cursor.continue(); return; }
      if (query.errorCode && r.errorCode !== query.errorCode) { cursor.continue(); return; }
      if (query.executionStage && r.executionStage !== query.executionStage) { cursor.continue(); return; }
      records.push(r);
      cursor.continue();
    };
    callCursor.onerror = () => reject(callCursor.error);
    const patCursor = tx.objectStore(FAILURE_PATTERNS_STORE).openCursor();
    patCursor.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest).result;
      if (!cursor) { done(); return; }
      const p = cursor.value as FailurePattern;
      if (query.toolName && p.toolName !== query.toolName) { cursor.continue(); return; }
      if (query.errorCode && p.errorCode !== query.errorCode) { cursor.continue(); return; }
      if (query.errorSubcode && p.errorSubcode !== query.errorSubcode) { cursor.continue(); return; }
      if (query.executionStage && p.executionStage !== query.executionStage) { cursor.continue(); return; }
      failures.push(p);
      cursor.continue();
    };
    patCursor.onerror = () => reject(patCursor.error);
  });

  records.sort((a, b) => b.createdAt - a.createdAt);
  failures.sort((a, b) => b.lastSeenAt - a.lastSeenAt);

  const limit = query.limit || 50;

  for (const f of failures) {
    if (f.rootCause === 'CONFIRMED') {
      warnings.push(`Known failure: ${f.toolName} at ${f.executionStage} (${f.errorCode}) — ${f.correctiveAction}`);
    } else if (f.rootCause === 'PROBABLE') {
      warnings.push(`Probable failure pattern: ${f.toolName} at ${f.executionStage} (${f.errorCode}) — ${f.rootCauseNote || 'root cause not confirmed'}`);
    }
  }

  return {
    records: records.slice(0, limit),
    failures: failures.slice(0, limit),
    suggestedPayloads,
    warnings,
  };
}

export async function recordMetaAdsFailureCase(caseData: Omit<MetaAdsFailureCase, 'caseId'>): Promise<MetaAdsFailureCase> {
  const db = await openDb();
  const caseId = `meta-ads-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const full: MetaAdsFailureCase = { ...caseData, caseId };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([META_ADS_CASES_STORE], 'readwrite');
    tx.objectStore(META_ADS_CASES_STORE).add(full);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return full;
}

export async function seedMetaAdsFailureCase(): Promise<MetaAdsFailureCase | null> {
  const existing = await listMetaAdsFailureCases();
  if (existing.length > 0) return existing[0];
  return recordMetaAdsFailureCase({
    summary: 'Meta Ads Ad attachment failure after successful lead form, campaign, and ad set creation.',
    leadFormCreation: 'SUCCESS',
    campaignCreation: 'SUCCESS',
    adSetCreation: 'SUCCESS',
    adAttachment: 'FAILED',
    currentAdCount: 0,
    shapes: {
      A: {
        description: 'external link present; creative created, attachment failed',
        result: 'FAILED',
        note: 'Creative was created but attaching to the ad failed.',
      },
      B: {
        description: 'external link absent and image absent; creative creation returned HTTP 400',
        result: 'FAILED',
        note: 'HTTP 400 on creative creation without link or image.',
      },
      C: {
        description: 'not verified',
        result: 'UNVERIFIED',
        note: 'Shape C has not been tested yet.',
      },
    },
    hypothesis: 'Link-free creative may require a valid image.',
    rootCauseStatus: 'PROBABLE',
    status: 'PROBABLE',
    nextProposedTest: 'Prepare a link-free, image-bearing creative payload. Do not execute any Meta write without separate explicit authorization.',
    authorizationRequired: true,
  });
}

export async function getMetaAdsFailureCase(caseId: string): Promise<MetaAdsFailureCase | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([META_ADS_CASES_STORE], 'readonly');
    const req = tx.objectStore(META_ADS_CASES_STORE).get(caseId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function listMetaAdsFailureCases(): Promise<MetaAdsFailureCase[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([META_ADS_CASES_STORE], 'readonly');
    const results: MetaAdsFailureCase[] = [];
    const cursorReq = tx.objectStore(META_ADS_CASES_STORE).openCursor();
    cursorReq.onsuccess = (e) => {
      const cursor = (e.target as IDBRequest).result;
      if (!cursor) { resolve(results); return; }
      results.push(cursor.value as MetaAdsFailureCase);
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
}

export async function clearKnowledgeBase(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([TOOL_CALLS_STORE, FAILURE_PATTERNS_STORE, META_ADS_CASES_STORE], 'readwrite');
    tx.objectStore(TOOL_CALLS_STORE).clear();
    tx.objectStore(FAILURE_PATTERNS_STORE).clear();
    tx.objectStore(META_ADS_CASES_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
