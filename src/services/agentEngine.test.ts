import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseNaturalLanguageIntent,
  runAgentTurn,
} from './agentEngine';
import { INITIAL_PROVIDERS, INITIAL_WORKSPACES } from '../data/seedData';
import { WorkspaceProject } from '../types/harness';

function cloneWorkspace(): WorkspaceProject {
  const base = INITIAL_WORKSPACES[0];
  return {
    ...base,
    files: Object.fromEntries(
      Object.entries(base.files).map(([k, v]) => [k, { ...v }]),
    ),
  };
}

test('parseNaturalLanguageIntent routes distinct English and Hinglish tasks accurately', () => {
  const files = Object.keys(INITIAL_WORKSPACES[0].files);

  assert.equal(parseNaturalLanguageIntent('list all workspace files', files).intent, 'LIST_FILES');
  assert.equal(parseNaturalLanguageIntent('package.json me kya scripts hai?', files).intent, 'READ_FILE');
  assert.equal(parseNaturalLanguageIntent('package.json me kya scripts hai?', files).referencedFile, 'package.json');
  assert.equal(parseNaturalLanguageIntent('Create src/utils/math.ts with add and multiply', files).intent, 'CREATE_UPDATE');
  assert.equal(parseNaturalLanguageIntent('Create src/utils/math.ts with add and multiply', files).targetNewPath, 'src/utils/math.ts');
  assert.equal(parseNaturalLanguageIntent('delete README.md', files).intent, 'DELETE_FILE');
  assert.equal(parseNaturalLanguageIntent('run git status', files).intent, 'TERMINAL_SHELL');
  assert.equal(parseNaturalLanguageIntent('run npm run build', files).intent, 'BUILD_TEST');
  assert.equal(parseNaturalLanguageIntent('check my meta ads campaigns', files).intent, 'MARKETING_ADS');
});

test('runAgentTurn executes real workspace tasks and returns distinct responses', async () => {
  const ws = cloneWorkspace();
  const provider = INITIAL_PROVIDERS[0];

  const makeCallbacks = () => ({
    onWorkspaceWrite: (p: string, c: string) => {
      ws.files[p] = { path: p, content: c, updatedAt: Date.now(), size: c.length };
    },
    onWorkspaceDelete: (paths: string[]) => {
      for (const p of paths) delete ws.files[p];
    },
    onTodosUpdate: () => {},
  });

  // 1. Read package.json scripts
  const r1 = await runAgentTurn({
    prompt: 'package.json me kaunse scripts hai?',
    history: [],
    workspace: ws,
    provider,
    model: 'harness-agent-v1',
    mode: 'BUILD',
    thinkingLevel: 'MEDIUM',
    callbacks: makeCallbacks(),
  });
  assert.ok(r1.text.includes('tsc -b && vite build'));

  // 2. Create real TypeScript file
  const r2 = await runAgentTurn({
    prompt: 'Create src/utils/math.ts with add and multiply functions',
    history: [],
    workspace: ws,
    provider,
    model: 'harness-agent-v1',
    mode: 'BUILD',
    thinkingLevel: 'MEDIUM',
    callbacks: makeCallbacks(),
  });
  assert.ok(ws.files['src/utils/math.ts']);
  assert.ok(ws.files['src/utils/math.ts'].content.includes('export function add'));
  assert.ok(ws.files['src/utils/math.ts'].content.includes('export function multiply'));
  assert.notEqual(r1.text, r2.text);

  // 3. Math calculation
  const r3 = await runAgentTurn({
    prompt: 'what is 25 * 4?',
    history: [],
    workspace: ws,
    provider,
    model: 'harness-agent-v1',
    mode: 'BUILD',
    thinkingLevel: 'LOW',
    callbacks: makeCallbacks(),
  });
  assert.ok(r3.text.includes('100'));
  assert.notEqual(r2.text, r3.text);

  // 4. Shell command execution
  const r4 = await runAgentTurn({
    prompt: 'run git status',
    history: [],
    workspace: ws,
    provider,
    model: 'harness-agent-v1',
    mode: 'BUILD',
    thinkingLevel: 'LOW',
    callbacks: makeCallbacks(),
  });
  assert.ok(r4.text.includes('On branch main'));
  assert.notEqual(r3.text, r4.text);

  // 5. Delete created file
  const r5 = await runAgentTurn({
    prompt: 'delete src/utils/math.ts',
    history: [],
    workspace: ws,
    provider,
    model: 'harness-agent-v1',
    mode: 'BUILD',
    thinkingLevel: 'LOW',
    callbacks: makeCallbacks(),
  });
  assert.equal(ws.files['src/utils/math.ts'], undefined);
  assert.ok(r5.text.includes('Deleted `src/utils/math.ts`'));
});

test('general and Hinglish conceptual questions route to /api/chat and surface errors cleanly', async () => {
  const ws = cloneWorkspace();
  const provider = INITIAL_PROVIDERS[0];
  const files = Object.keys(ws.files);

  assert.equal(parseNaturalLanguageIntent('python k bare me batao', files).intent, 'GENERAL_QUERY');
  assert.equal(parseNaturalLanguageIntent('gemini api kaise kaam karta hai?', files).intent, 'GENERAL_QUERY');
  assert.equal(parseNaturalLanguageIntent('how to create a python function?', files).intent, 'GENERAL_QUERY');

  let calledUrl = '';
  let sentBody: Record<string, unknown> | null = null;
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calledUrl = String(input);
    sentBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        text: 'Python ek high-level, interpreted programming language hai jo readability aur simplicity ke liye famous hai.',
        model: 'gemini-4-hydrogen',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const reply = await runAgentTurn({
    prompt: 'python k bare me batao',
    history: [],
    workspace: ws,
    provider,
    model: 'openrouter/free',
    mode: 'BUILD',
    thinkingLevel: 'MEDIUM',
    callbacks: {
      onWorkspaceWrite: () => {},
      onTodosUpdate: () => {},
    },
    fetchImpl: mockFetch,
  });

  assert.equal(calledUrl, '/api/chat');
  assert.equal(sentBody?.prompt, 'python k bare me batao');
  assert.ok(reply.text.includes('Python ek high-level'));
  assert.equal(reply.toolCalls.length, 0);
  assert.equal(reply.isError, undefined);

  const errorFetch = (async () =>
    new Response(
      JSON.stringify({ error: 'Server Gemini API key is not configured.' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

  const errReply = await runAgentTurn({
    prompt: 'python k bare me batao',
    history: [],
    workspace: ws,
    provider,
    model: 'openrouter/free',
    mode: 'BUILD',
    thinkingLevel: 'MEDIUM',
    callbacks: {
      onWorkspaceWrite: () => {},
      onTodosUpdate: () => {},
    },
    fetchImpl: errorFetch,
  });

  assert.equal(errReply.isError, true);
  assert.ok(errReply.text.includes('Server Gemini API key is not configured.'));

  let createdContent = '';
  await runAgentTurn({
    prompt: 'Create src/utils/greet.ts with greetUser function',
    history: [],
    workspace: ws,
    provider,
    model: 'harness-agent-v1',
    mode: 'BUILD',
    thinkingLevel: 'LOW',
    callbacks: {
      onWorkspaceWrite: (_p, c) => {
        createdContent = c;
      },
      onTodosUpdate: () => {},
    },
  });
  assert.ok(createdContent.includes('export function greetUser'));

  let geminiUrl = '';
  let geminiPayload: Record<string, unknown> | null = null;
  const geminiProvider = INITIAL_PROVIDERS.find((p) => p.kind === 'GEMINI');
  assert.ok(geminiProvider);
  assert.equal(geminiProvider.model, 'gemini-4-hydrogen');

  const geminiReply = await runAgentTurn({
    prompt: 'Explain React state',
    history: [],
    workspace: ws,
    provider: geminiProvider,
    model: 'gemini-4-hydrogen',
    mode: 'BUILD',
    thinkingLevel: 'MEDIUM',
    callbacks: {
      onWorkspaceWrite: () => {},
      onTodosUpdate: () => {},
    },
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      geminiUrl = String(input);
      geminiPayload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ text: 'React state holds dynamic component data.', model: 'gemini-4-hydrogen' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  assert.equal(geminiUrl, '/api/chat');
  assert.equal(geminiPayload?.model, 'gemini-4-hydrogen');
  assert.ok(geminiReply.text.includes('React state'));

  assert.equal(
    parseNaturalLanguageIntent('Mahesh ka zip file banaa De pure project ka aur downloading de de', files).intent,
    'PROJECT_ZIP',
  );
  const zipReply = await runAgentTurn({
    prompt: 'Mahesh ka zip file banaa De pure project ka aur downloading de de',
    history: [],
    workspace: ws,
    provider,
    model: 'harness-agent-v1',
    mode: 'BUILD',
    thinkingLevel: 'LOW',
    callbacks: { onWorkspaceWrite: () => {}, onTodosUpdate: () => {} },
  });
  assert.ok(zipReply.text.includes('/api/download-project-zip?name=mahesh'));
});
