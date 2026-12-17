export type ApkBuildVariant = 'debug' | 'release';

export const BUILD_WORKFLOW_PATH = '.github/workflows/build.yml';

export const BUILD_WORKFLOW_YML = `name: Build Android APK

on:
  workflow_dispatch:
    inputs:
      build_type:
        description: 'Android APK build variant'
        required: true
        default: 'debug'
        type: choice
        options:
          - debug
          - release
      app_id:
        description: 'Android applicationId'
        required: false
        default: 'com.androidharness.app'
        type: string
      app_name:
        description: 'Android app display name'
        required: false
        default: 'AndroidHarness'
        type: string
  push:
    branches:
      - main
      - master
  pull_request:
    branches:
      - main
      - master

permissions:
  contents: read
  actions: read

jobs:
  build-apk:
    name: Build Android APK (\${{ inputs.build_type || 'debug' }})
    runs-on: ubuntu-latest
    timeout-minutes: 25

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js 20
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'npm'

      - name: Setup Java JDK 21
        uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '21'

      - name: Setup Android SDK
        uses: android-actions/setup-android@v3

      - name: Setup Gradle cache
        uses: gradle/actions/setup-gradle@v4
        with:
          cache-read-only: false

      - name: Install dependencies & build web bundle
        run: |
          npm ci || npm install
          npm run lint
          npm run build

      - name: Prepare Android Gradle project
        id: prepare_android
        env:
          APP_ID: \${{ inputs.app_id || 'com.androidharness.app' }}
          APP_NAME: \${{ inputs.app_name || 'AndroidHarness' }}
        run: |
          if [ -f "./gradlew" ]; then
            echo "gradle_dir=." >> "$GITHUB_OUTPUT"
            chmod +x ./gradlew
          elif [ -f "./android/gradlew" ]; then
            echo "gradle_dir=android" >> "$GITHUB_OUTPUT"
            chmod +x ./android/gradlew
          else
            echo "No native Android Gradle folder detected; scaffolding Capacitor Android wrapper..."
            npm install --no-save @capacitor/core@^7.0.0 @capacitor/cli@^7.0.0 @capacitor/android@^7.0.0
            node -e 'const fs=require("fs");fs.writeFileSync("capacitor.config.json",JSON.stringify({appId:process.env.APP_ID,appName:process.env.APP_NAME,webDir:"dist"},null,2));'
            npx cap add android
            npx cap sync android
            chmod +x ./android/gradlew
            echo "gradle_dir=android" >> "$GITHUB_OUTPUT"
          fi

      - name: Build Android APK
        id: build_apk
        env:
          BUILD_TYPE: \${{ inputs.build_type || 'debug' }}
          GRADLE_DIR: \${{ steps.prepare_android.outputs.gradle_dir }}
        run: |
          cd "$GRADLE_DIR"
          if [ "$BUILD_TYPE" = "release" ]; then
            ./gradlew assembleRelease --no-daemon --stacktrace
          else
            ./gradlew assembleDebug --no-daemon --stacktrace
          fi

      - name: Locate built APK
        id: find_apk
        env:
          GRADLE_DIR: \${{ steps.prepare_android.outputs.gradle_dir }}
        run: |
          APK_PATH=$(find "$GRADLE_DIR/app/build/outputs/apk" -type f -name "*.apk" 2>/dev/null | head -n 1 || true)
          if [ -z "$APK_PATH" ]; then
            APK_PATH=$(find "$GRADLE_DIR" -type f -name "*.apk" | head -n 1 || true)
          fi
          if [ -z "$APK_PATH" ]; then
            echo "Error: No APK file generated under $GRADLE_DIR"
            exit 1
          fi
          echo "apk_path=$APK_PATH" >> "$GITHUB_OUTPUT"
          echo "Built APK: $APK_PATH ($(du -h "$APK_PATH" | cut -f1))"

      - name: Upload APK artifact
        uses: actions/upload-artifact@v4
        with:
          name: android-harness-\${{ inputs.build_type || 'debug' }}-apk
          path: \${{ steps.find_apk.outputs.apk_path }}
          retention-days: 30
          if-no-files-found: error

      - name: Write workflow summary
        if: always()
        run: |
          echo "### Android APK Build" >> "$GITHUB_STEP_SUMMARY"
          echo "- Variant: \\\`\${{ inputs.build_type || 'debug' }}\\\`" >> "$GITHUB_STEP_SUMMARY"
          echo "- APK: \\\`\${{ steps.find_apk.outputs.apk_path }}\\\`" >> "$GITHUB_STEP_SUMMARY"
`;

export interface WorkflowValidationResult {
  ok: boolean;
  checks: { label: string; passed: boolean }[];
}

export function validateBuildWorkflowYaml(yamlText: string): WorkflowValidationResult {
  const checks = [
    {
      label: 'Manual Run Flow trigger (workflow_dispatch)',
      passed: /\bworkflow_dispatch\s*:/.test(yamlText),
    },
    {
      label: 'APK variant input (build_type: debug / release)',
      passed: /\bbuild_type\s*:/.test(yamlText) && /assembleDebug/.test(yamlText),
    },
    {
      label: 'Java 21 & Android SDK setup',
      passed:
        /setup-java/.test(yamlText) &&
        /java-version:\s*['"]?21['"]?/.test(yamlText) &&
        /setup-android/.test(yamlText),
    },
    {
      label: 'Gradle APK assemble step',
      passed: /\.\/gradlew\s+assemble(Debug|Release)/.test(yamlText),
    },
    {
      label: 'APK artifact upload step',
      passed: /actions\/upload-artifact@v4/.test(yamlText),
    },
  ];
  return {
    ok: checks.every((c) => c.passed),
    checks,
  };
}

export function parseGithubRepoSlug(
  raw: string,
): { ok: true; owner: string; repo: string; slug: string } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!trimmed) {
    return {
      ok: false,
      error: 'Enter a GitHub repository (e.g. sandyjbkp-coder/AndroidHarness-Stabilized).',
    };
  }

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!/github\.com$/i.test(parsed.hostname)) {
        return { ok: false, error: 'Repository URL must point to github.com.' };
      }
      candidate = parsed.pathname.replace(/^\/+|\/+$/g, '');
    } catch {
      return { ok: false, error: `Invalid repository URL "${raw}".` };
    }
  }

  const parts = candidate.split('/').filter(Boolean);
  if (parts.length < 2) {
    return {
      ok: false,
      error: 'Use owner/repo format (e.g. sandyjbkp-coder/AndroidHarness-Stabilized).',
    };
  }

  const [owner, repo] = parts;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return { ok: false, error: `Invalid GitHub repository slug "${owner}/${repo}".` };
  }

  return { ok: true, owner, repo, slug: `${owner}/${repo}` };
}

export interface GithubWorkflowRunSummary {
  id: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  headBranch: string;
}

export async function dispatchGithubBuildWorkflow(params: {
  repoInput: string;
  token: string;
  branch?: string;
  buildType?: ApkBuildVariant;
  appId?: string;
  appName?: string;
  workflowFile?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; slug: string; branch: string; buildType: ApkBuildVariant } | { ok: false; error: string }> {
  const parsed = parseGithubRepoSlug(params.repoInput);
  if (!parsed.ok) return parsed;

  const token = params.token.trim();
  if (!token) {
    return {
      ok: false,
      error: 'GitHub Personal Access Token (with workflow scope) is required to trigger Run Flow.',
    };
  }

  const branch = (params.branch || 'main').trim() || 'main';
  const buildType: ApkBuildVariant = params.buildType === 'release' ? 'release' : 'debug';
  const workflowFile = params.workflowFile || 'build.yml';
  const fetchImpl = params.fetchImpl || fetch;

  const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      ref: branch,
      inputs: {
        build_type: buildType,
        app_id: (params.appId || 'com.androidharness.app').trim(),
        app_name: (params.appName || 'AndroidHarness').trim(),
      },
    }),
  });

  if (res.status === 204 || res.ok) {
    return { ok: true, slug: parsed.slug, branch, buildType };
  }

  const errPayload = (await res.json().catch(() => null)) as { message?: string } | null;
  const detail = errPayload?.message ? `: ${errPayload.message}` : '';
  return {
    ok: false,
    error: `GitHub Actions dispatch failed (HTTP ${res.status})${detail}`,
  };
}

export async function fetchLatestBuildRuns(params: {
  repoInput: string;
  token: string;
  workflowFile?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; runs: GithubWorkflowRunSummary[] } | { ok: false; error: string }> {
  const parsed = parseGithubRepoSlug(params.repoInput);
  if (!parsed.ok) return parsed;

  const token = params.token.trim();
  const workflowFile = params.workflowFile || 'build.yml';
  const fetchImpl = params.fetchImpl || fetch;
  const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=5`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetchImpl(url, { method: 'GET', headers });
  const json = (await res.json().catch(() => null)) as {
    message?: string;
    workflow_runs?: {
      id: number;
      status: string;
      conclusion: string | null;
      html_url: string;
      created_at: string;
      head_branch: string;
    }[];
  } | null;

  if (!res.ok) {
    const detail = json?.message ? `: ${json.message}` : '';
    return { ok: false, error: `Could not fetch workflow runs (HTTP ${res.status})${detail}` };
  }

  const runs: GithubWorkflowRunSummary[] = (json?.workflow_runs || []).map((r) => ({
    id: r.id,
    status: r.status,
    conclusion: r.conclusion,
    htmlUrl: r.html_url,
    createdAt: r.created_at,
    headBranch: r.head_branch,
  }));

  return { ok: true, runs };
}
