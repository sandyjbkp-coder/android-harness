import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILD_WORKFLOW_PATH,
  BUILD_WORKFLOW_YML,
  dispatchGithubBuildWorkflow,
  fetchLatestBuildRuns,
  parseGithubRepoSlug,
  validateBuildWorkflowYaml,
} from './buildWorkflowService';
import { executeWorkspaceCommand } from './agentEngine';
import { INITIAL_WORKSPACES } from '../data/seedData';

test('BUILD_WORKFLOW_YML passes all APK workflow validation checks', () => {
  const res = validateBuildWorkflowYaml(BUILD_WORKFLOW_YML);
  assert.equal(res.ok, true);
  assert.equal(res.checks.length, 5);
  assert.ok(res.checks.every((c) => c.passed));
});

test('on-disk .github/workflows/build.yml exists and passes all checks', () => {
  const diskPath = path.resolve(process.cwd(), BUILD_WORKFLOW_PATH);
  assert.equal(fs.existsSync(diskPath), true);
  const diskContent = fs.readFileSync(diskPath, 'utf8');
  const res = validateBuildWorkflowYaml(diskContent);
  assert.equal(res.ok, true);
  assert.equal(diskContent.trim(), BUILD_WORKFLOW_YML.trim());
  assert.ok(diskContent.includes("java-version: '21'"));
  assert.equal(diskContent.includes('bundledWebRuntime'), false);
});

test('executeWorkspaceCommand validates build.yml for ./gradlew and gh workflow commands', () => {
  const ws = INITIAL_WORKSPACES[0];
  const debugRes = executeWorkspaceCommand('./gradlew assembleDebug', ws);
  assert.equal(debugRes.exitCode, 0);
  assert.ok(debugRes.lines.some((l) => l.includes('APK Run Flow ready')));

  const ghRes = executeWorkspaceCommand('gh workflow run build.yml -f build_type=release', ws);
  assert.equal(ghRes.exitCode, 0);
  assert.ok(ghRes.lines.some((l) => l.includes('assembleRelease')));

  const wsWithoutWorkflow = {
    ...ws,
    files: Object.fromEntries(
      Object.entries(ws.files).filter(([k]) => k !== BUILD_WORKFLOW_PATH),
    ),
  };
  const failRes = executeWorkspaceCommand('./gradlew assembleDebug', wsWithoutWorkflow);
  assert.equal(failRes.exitCode, 1);
  assert.ok(failRes.lines.some((l) => l.includes('Missing GitHub Actions APK workflow file')));
});

test('parseGithubRepoSlug supports owner/repo and full github URLs', () => {
  const slugRes = parseGithubRepoSlug('sandyjbkp-coder/AndroidHarness-Stabilized');
  assert.equal(slugRes.ok, true);
  if (slugRes.ok) {
    assert.equal(slugRes.owner, 'sandyjbkp-coder');
    assert.equal(slugRes.repo, 'AndroidHarness-Stabilized');
  }

  const urlRes = parseGithubRepoSlug('https://github.com/sandyjbkp-coder/AndroidHarness-Stabilized.git');
  assert.equal(urlRes.ok, true);
  if (urlRes.ok) {
    assert.equal(urlRes.slug, 'sandyjbkp-coder/AndroidHarness-Stabilized');
  }

  const badRes = parseGithubRepoSlug('not-a-repo');
  assert.equal(badRes.ok, false);
});

test('dispatchGithubBuildWorkflow posts workflow_dispatch payload and handles responses', async () => {
  let capturedUrl = '';
  let capturedBody = '';
  const mockOk = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = String(init?.body || '');
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const res = await dispatchGithubBuildWorkflow({
    repoInput: 'sandyjbkp-coder/AndroidHarness-Stabilized',
    token: 'ghp_test_token',
    branch: 'main',
    buildType: 'debug',
    fetchImpl: mockOk,
  });

  assert.equal(res.ok, true);
  assert.ok(capturedUrl.includes('/repos/sandyjbkp-coder/AndroidHarness-Stabilized/actions/workflows/build.yml/dispatches'));
  const parsedBody = JSON.parse(capturedBody);
  assert.equal(parsedBody.ref, 'main');
  assert.equal(parsedBody.inputs.build_type, 'debug');

  const mockErr = (async () =>
    new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })) as typeof fetch;

  const errRes = await dispatchGithubBuildWorkflow({
    repoInput: 'sandyjbkp-coder/AndroidHarness-Stabilized',
    token: 'bad',
    fetchImpl: mockErr,
  });
  assert.equal(errRes.ok, false);
  if (!errRes.ok) {
    assert.ok(errRes.error.includes('HTTP 401'));
  }
});

test('fetchLatestBuildRuns parses GitHub workflow runs list', async () => {
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        workflow_runs: [
          {
            id: 9001,
            status: 'completed',
            conclusion: 'success',
            html_url: 'https://github.com/sandyjbkp-coder/AndroidHarness-Stabilized/actions/runs/9001',
            created_at: '2026-12-15T13:00:00Z',
            head_branch: 'main',
          },
        ],
      }),
      { status: 200 },
    )) as typeof fetch;

  const res = await fetchLatestBuildRuns({
    repoInput: 'sandyjbkp-coder/AndroidHarness-Stabilized',
    token: 'ghp_test',
    fetchImpl: mockFetch,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.runs.length, 1);
    assert.equal(res.runs[0].id, 9001);
    assert.equal(res.runs[0].conclusion, 'success');
  }
});
