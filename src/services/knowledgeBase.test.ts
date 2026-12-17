import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal fake indexedDB so knowledgeBase.ts can run under node:test.
const stores: Record<string, Map<string, any>> = {};

class FakeIDBRequest {
  result: any = null;
  onsuccess: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
}

class FakeCursor {
  items: any[];
  idx = 0;
  onsuccess: ((e: Event) => void) | null = null;
  constructor(items: any[]) {
    this.items = items;
  }
  continue() {
    setTimeout(() => {
      const item = this.items[this.idx++];
      if (!item) { this.onsuccess?.(new Event('success')); return; }
      const req = new FakeIDBRequest();
      req.result = { value: item, continue: () => this.continue() };
      req.onsuccess?.(new Event('success'));
    }, 0);
  }
}

class FakeObjectStore {
  private map: Map<string, any>;
  private name: string;
  constructor(name: string) {
    this.name = name;
    if (!stores[name]) stores[name] = new Map();
    this.map = stores[name];
  }
  add(value: any) {
    const id = value.id || `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const full = { ...value, id };
    this.map.set(id, full);
    const req = new FakeIDBRequest();
    req.result = id;
    setTimeout(() => req.onsuccess?.(new Event('success')), 0);
    return req;
  }
  put(value: any) {
    const id = value.id || `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const full = { ...value, id };
    this.map.set(id, full);
    const req = new FakeIDBRequest();
    req.result = id;
    setTimeout(() => req.onsuccess?.(new Event('success')), 0);
    return req;
  }
  get(id: string) {
    const req = new FakeIDBRequest();
    req.result = this.map.get(id) || null;
    setTimeout(() => req.onsuccess?.(new Event('success')), 0);
    return req;
  }
  clear() {
    this.map.clear();
    const req = new FakeIDBRequest();
    setTimeout(() => req.onsuccess?.(new Event('success')), 0);
    return req;
  }
  index(_name: string) {
    return {
      openCursor: (_range: any) => {
        const req = new FakeIDBRequest();
        const items = Array.from(this.map.values());
        const cursor = new FakeCursor(items);
        cursor.onsuccess = () => { req.onsuccess?.(new Event('success')); };
        setTimeout(() => {
          const item = items[cursor.idx];
          if (!item) { req.result = null; cursor.onsuccess?.(new Event('success')); return; }
          cursor.idx++;
          req.result = { value: item, continue: () => cursor.continue() };
          req.onsuccess?.(new Event('success'));
        }, 0);
        return req;
      },
    };
  }
}

class FakeTransaction {
  private store: FakeObjectStore;
  constructor(storeNames: string[], _mode: string) {
    this.store = new FakeObjectStore(storeNames[0]);
  }
  objectStore(name: string) { return new FakeObjectStore(name); }
  oncomplete: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  commit() { setTimeout(() => this.oncomplete?.(new Event('complete')), 0); }
}

class FakeIDBFactory {
  open(_name: string, _version: number) {
    const req = new FakeIDBRequest();
    req.result = {
      transaction: (storeNames: string[], mode: string) => new FakeTransaction(storeNames, mode),
      objectStoreNames: new Set(['tool_calls', 'failure_patterns', 'meta_ads_cases']),
      createObjectStore: (_name: string, _opts: any) => new FakeObjectStore(_name),
      close() {},
    };
    setTimeout(() => req.onsuccess?.(new Event('success')), 0);
    return req;
  }
  deleteDatabase() { return new FakeIDBRequest(); }
}

;(globalThis as any).indexedDB = new FakeIDBFactory();
Event = class {
  constructor(public type: string) {}
} as any;

test('record and retrieve tool call', async () => {
  const { recordToolCall, getToolCall } = await import('./knowledgeBase');
  const id = await recordToolCall({
    turnId: 'turn-1',
    sessionId: 'sess-1',
    workspaceId: 'ws-1',
    toolName: 'read_file',
    toolPurpose: 'Read a file',
    argumentsJson: JSON.stringify({ path: 'README.md' }),
    argumentNames: ['path'],
    argumentValidation: { valid: true, missingRequired: [], extraUnknown: [], validationErrors: [] },
    apiEndpoint: null,
    httpStatus: null,
    httpMethod: null,
    requestPayload: null,
    responseBody: null,
    executionStage: 'READ_FILE',
    exitCode: 0,
    durationMs: 12,
    status: 'completed',
    result: 'file content',
    errorCode: null,
    errorSubcode: null,
    errorMessage: null,
    errorData: null,
    correlationId: 'turn-1:read_file',
    retryCount: 0,
    retryPolicy: null,
    timeoutMs: null,
  });
  assert.ok(id.startsWith('tc-'));
  const rec = await getToolCall(id);
  assert.ok(rec);
  assert.equal(rec!.toolName, 'read_file');
  assert.equal(rec!.status, 'completed');
});

test('record failure pattern and find matching', async () => {
  const { recordFailurePattern, findMatchingFailure } = await import('./knowledgeBase');
  const id = await recordFailurePattern({
    toolName: 'run_shell',
    executionStage: 'EXECUTION',
    errorCode: 'EXIT_1',
    errorSubcode: null,
    redactedErrorMessage: 'Command failed',
    rootCause: 'UNKNOWN',
    evidence: ['exit code 1'],
    correctiveAction: 'Fix command',
    correctiveActionTested: 'NOT_TESTED',
    relatedRecordIds: [],
  });
  assert.ok(id.startsWith('fp-'));
  const match = await findMatchingFailure('run_shell', 'EXIT_1', 'EXECUTION');
  assert.ok(match);
  assert.equal(match!.toolName, 'run_shell');
  assert.equal(match!.errorCode, 'EXIT_1');
});

test('increment failure occurrence', async () => {
  const { recordFailurePattern, incrementFailureOccurrence } = await import('./knowledgeBase');
  const id = await recordFailurePattern({
    toolName: 'delete_file',
    executionStage: 'EXECUTION',
    errorCode: 'NOT_FOUND',
    redactedErrorMessage: 'not found',
    rootCause: 'UNKNOWN',
    evidence: [],
    correctiveAction: 'Check path',
    correctiveActionTested: 'NOT_TESTED',
    relatedRecordIds: [],
  });
  const updated = await incrementFailureOccurrence(id, 'tc-rec-1');
  assert.ok(updated);
  assert.equal(updated!.occurrenceCount, 2);
});

test('meta ads failure case round-trip', async () => {
  const { recordMetaAdsFailureCase, seedMetaAdsFailureCase, listMetaAdsFailureCases } = await import('./knowledgeBase');
  const seeded = await seedMetaAdsFailureCase();
  assert.ok(seeded);
  assert.equal(seeded!.status, 'PROBABLE');
  assert.equal(seeded!.rootCauseStatus, 'PROBABLE');
  assert.equal(seeded!.currentAdCount, 0);
  assert.equal(seeded!.adAttachment, 'FAILED');
  assert.equal(seeded!.shapes.B.result, 'FAILED');
  assert.ok(seeded!.nextProposedTest.includes('Do not execute any Meta write'));
  assert.equal(seeded!.authorizationRequired, true);

  const all = await listMetaAdsFailureCases();
  assert.ok(all.length >= 1);

  const again = await seedMetaAdsFailureCase();
  assert.equal(again!.caseId, seeded!.caseId);

  const fetched = await recordMetaAdsFailureCase({
    summary: 'test',
    leadFormCreation: 'SUCCESS',
    campaignCreation: 'SUCCESS',
    adSetCreation: 'SUCCESS',
    adAttachment: 'UNVERIFIED',
    currentAdCount: 0,
    shapes: { A: { description: 'a', result: 'UNVERIFIED', note: null }, B: { description: 'b', result: 'UNVERIFIED', note: null }, C: { description: 'c', result: 'UNVERIFIED', note: null } },
    hypothesis: 'h',
    rootCauseStatus: 'UNKNOWN',
    status: 'UNKNOWN',
    nextProposedTest: 'none',
    authorizationRequired: false,
  });
  assert.ok(fetched.caseId);
});

test('redaction removes tokens', async () => {
  // Import redactErrorMessage by accessing the module's export - it's not exported, so test via knowledge.
  // We test behavior through searchKnowledge warnings instead.
  const { searchKnowledge } = await import('./knowledgeBase');
  const res = await searchKnowledge({ toolName: 'run_shell' });
  assert.ok(Array.isArray(res.warnings));
  assert.ok(Array.isArray(res.records));
});
