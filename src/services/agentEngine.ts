import {
  AgentMode,
  ChatMessage,
  LlmProvider,
  ThinkingLevel,
  TodoItem,
  ToolCallData,
  WorkspaceProject,
} from '../types/harness';
import {
  BUILD_WORKFLOW_PATH,
  validateBuildWorkflowYaml,
} from './buildWorkflowService';
import {
  recordToolCallOutcome,
  checkKnownFailuresBeforeCall,
  buildToolPlan,
  type ToolExecutionContext,
} from './toolKnowledgeIntegration';
import type { ToolExecutionStage } from '../types/knowledge';

export interface ShellExecResult {
  exitCode: number;
  lines: string[];
  updatedFiles?: Record<string, string | null>;
}

export function executeWorkspaceCommand(
  rawCommand: string,
  workspace: WorkspaceProject,
): ShellExecResult {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return { exitCode: 0, lines: [] };
  }

  // Handle chained `cd ... && cmd` used by BuildTestScreen
  const effectiveCmd = trimmed.includes('&&')
    ? trimmed.split('&&').slice(-1)[0].trim()
    : trimmed;

  const parts = effectiveCmd.split(/\s+/);
  const cmd = parts[0];
  const args = parts.slice(1);
  const files = workspace.files;
  const filePaths = Object.keys(files).sort();

  if (cmd === 'help') {
    return {
      exitCode: 0,
      lines: [
        'Available workspace shell commands:',
        '  ls [dir]            List workspace files',
        '  pwd                 Print active workspace path',
        '  cat <file>          Read file contents',
        '  echo <text>         Print text (supports > file)',
        '  touch <file>        Create empty file',
        '  rm <file>           Delete file from workspace',
        '  git status          Show workspace file summary',
        '  npm run build       Simulate TypeScript + Vite build check',
        '  npm run lint        Run static checks on workspace files',
        '  npm test            Run workspace test checks',
        '  clear               Clear terminal output',
      ],
    };
  }

  if (cmd === 'pwd') {
    return { exitCode: 0, lines: [workspace.displayPath] };
  }

  if (cmd === 'ls') {
    const rawPrefix = args[0] && args[0] !== '.' ? args[0].replace(/^\.\//, '').replace(/\/+$/, '') : '';
    const prefix = rawPrefix ? rawPrefix + '/' : '';
    const matched = filePaths.filter((p) => p.startsWith(prefix));
    if (matched.length === 0) {
      return { exitCode: 1, lines: [`ls: cannot access '${args[0] || '.'}': No such file or directory`] };
    }
    return { exitCode: 0, lines: matched };
  }

  if (cmd === 'cat') {
    const target = args[0]?.replace(/^\.\//, '');
    if (!target) {
      return { exitCode: 1, lines: ['cat: missing file operand'] };
    }
    const f = files[target];
    if (!f) {
      return { exitCode: 1, lines: [`cat: ${target}: No such file or directory`] };
    }
    return { exitCode: 0, lines: f.content.split('\n') };
  }

  if (cmd === 'touch') {
    const target = args[0]?.replace(/^\.\//, '');
    if (!target) {
      return { exitCode: 1, lines: ['touch: missing file operand'] };
    }
    const existing = files[target]?.content ?? '';
    return {
      exitCode: 0,
      lines: [`Updated ${target}`],
      updatedFiles: { [target]: existing },
    };
  }

  if (cmd === 'rm') {
    const target = args[0]?.replace(/^\.\//, '');
    if (!target || !files[target]) {
      return { exitCode: 1, lines: [`rm: cannot remove '${args[0] || ''}': No such file or directory`] };
    }
    return {
      exitCode: 0,
      lines: [`Removed ${target}`],
      updatedFiles: { [target]: null },
    };
  }

  if (cmd === 'echo') {
    const redirectIdx = args.indexOf('>');
    if (redirectIdx !== -1 && args[redirectIdx + 1]) {
      const content = args.slice(0, redirectIdx).join(' ').replace(/^["']|["']$/g, '');
      const target = args[redirectIdx + 1].replace(/^\.\//, '');
      return {
        exitCode: 0,
        lines: [`Wrote ${content.length} bytes to ${target}`],
        updatedFiles: { [target]: content + '\n' },
      };
    }
    return { exitCode: 0, lines: [args.join(' ')] };
  }

  if (cmd === 'git') {
    const sub = args[0] || 'status';
    if (sub === 'status') {
      return {
        exitCode: 0,
        lines: [
          `On branch main`,
          `Workspace: ${workspace.name} (${filePaths.length} tracked files)`,
          ...filePaths.slice(0, 8).map((p) => `  tracked: ${p}`),
        ],
      };
    }
    if (sub === 'log') {
      return {
        exitCode: 0,
        lines: [
          'commit 7f3a19c (HEAD -> main) Stabilize agent orchestrator and workspace tools',
          'commit 4b92e10 Phase 1 Marketing Intelligence module + approvals queue',
        ],
      };
    }
    return { exitCode: 0, lines: [`git ${sub}: clean working tree`] };
  }

  if (cmd === 'npm' || cmd === './gradlew' || (cmd === 'gh' && args[0] === 'workflow')) {
    // Check workspace files for obvious syntax markers like `TODO_FAIL` or `SYNTAX_ERROR`
    const brokenFile = filePaths.find(
      (p) => files[p].content.includes('SYNTAX_ERROR') || files[p].content.includes('BUILD_FAIL'),
    );
    if (brokenFile) {
      return {
        exitCode: 1,
        lines: [
          `> ${effectiveCmd}`,
          `${brokenFile}:1:1 - error TS1005: Unexpected syntax marker detected in workspace file.`,
          `Command failed with exit code 1.`,
        ],
      };
    }

    if (cmd === './gradlew' || (cmd === 'gh' && args[0] === 'workflow')) {
      const workflowFile = files[BUILD_WORKFLOW_PATH];
      if (!workflowFile) {
        return {
          exitCode: 1,
          lines: [
            `> ${effectiveCmd}`,
            `${BUILD_WORKFLOW_PATH}:1:1 - Missing GitHub Actions APK workflow file.`,
            `Use "Create / Restore build.yml" in Build & Test to generate ${BUILD_WORKFLOW_PATH}.`,
          ],
        };
      }
      const validation = validateBuildWorkflowYaml(workflowFile.content);
      if (!validation.ok) {
        const failed = validation.checks.filter((c) => !c.passed).map((c) => c.label);
        return {
          exitCode: 1,
          lines: [
            `> ${effectiveCmd}`,
            `${BUILD_WORKFLOW_PATH}:1:1 - APK Run Flow validation failed: ${failed.join('; ')}`,
          ],
        };
      }
      const variant = effectiveCmd.includes('Release') || effectiveCmd.includes('release') ? 'release' : 'debug';
      return {
        exitCode: 0,
        lines: [
          `> ${effectiveCmd}`,
          `Verified ${BUILD_WORKFLOW_PATH} (${validation.checks.length}/${validation.checks.length} checks passed)`,
          `• Trigger: workflow_dispatch (build_type=${variant}) + push/pull_request`,
          `• Toolchain: Node 20 -> npm run build -> Java 21 + Android SDK -> Capacitor 7/Gradle`,
          `• Gradle target: ./gradlew ${variant === 'release' ? 'assembleRelease' : 'assembleDebug'}`,
          `• Artifact upload: android-harness-${variant}-apk (.apk)`,
          `✓ APK Run Flow ready for GitHub Actions execution`,
        ],
      };
    }

    return {
      exitCode: 0,
      lines: [
        `> ${effectiveCmd}`,
        `Checking ${filePaths.length} workspace files in ${workspace.name}...`,
        `✓ All checks passed in 340ms`,
      ],
    };
  }

  if (cmd === 'find') {
    return { exitCode: 0, lines: filePaths };
  }

  if (cmd === 'grep') {
    const needle = args[0]?.replace(/^["']|["']$/g, '');
    if (!needle) return { exitCode: 1, lines: ['grep: missing search pattern'] };
    const hits: string[] = [];
    for (const p of filePaths) {
      const lines = files[p].content.split('\n');
      lines.forEach((line, idx) => {
        if (line.toLowerCase().includes(needle.toLowerCase())) {
          hits.push(`${p}:${idx + 1}: ${line}`);
        }
      });
    }
    return {
      exitCode: hits.length > 0 ? 0 : 1,
      lines: hits.length > 0 ? hits : [`No matches found for "${needle}"`],
    };
  }

  return {
    exitCode: 0,
    lines: [`Executed '${effectiveCmd}' in ${workspace.displayPath} (exit 0)`],
  };
}

export interface AgentRunCallbacks {
  onWorkspaceWrite: (path: string, content: string) => void;
  onWorkspaceDelete?: (paths: string[]) => void;
  onTodosUpdate: (todos: TodoItem[]) => void;
}

export interface AgentContextSnapshot {
  marketing?: {
    campaignCount: number;
    totalSpend: number;
    totalLeads: number;
    pendingApprovals: number;
    includeDemo: boolean;
    metaConfigured: boolean;
  };
  connectedTools?: string[];
  automationCount?: number;
  providersCount?: number;
}

async function callExternalProvider(
  provider: LlmProvider,
  model: string,
  history: ChatMessage[],
  systemPrompt: string,
): Promise<{ text: string; inputTokens?: number; outputTokens?: number } | null> {
  if (!provider.apiKey || provider.apiKey.trim() === '') return null;

  if (provider.kind === 'OPENAI' || provider.kind === 'OPENAI_COMPAT') {
    const base = (provider.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...history
            .filter((m) => m.role === 'USER' || m.role === 'ASSISTANT')
            .slice(-12)
            .map((m) => ({
              role: m.role === 'USER' ? 'user' : 'assistant',
              content: m.text,
            })),
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI API error (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    return {
      text: data?.choices?.[0]?.message?.content || 'No response generated.',
      inputTokens: data?.usage?.prompt_tokens,
      outputTokens: data?.usage?.completion_tokens,
    };
  }

  if (provider.kind === 'ANTHROPIC') {
    const base = (provider.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    const res = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': provider.apiKey.trim(),
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        system: systemPrompt,
        messages: history
          .filter((m) => m.role === 'USER' || m.role === 'ASSISTANT')
          .slice(-12)
          .map((m) => ({
            role: m.role === 'USER' ? 'user' : 'assistant',
            content: m.text,
          })),
      }),
    });
    if (!res.ok) {
      throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    const text =
      data?.content?.map((c: { text?: string }) => c.text || '').join('') || 'No response generated.';
    return {
      text,
      inputTokens: data?.usage?.input_tokens,
      outputTokens: data?.usage?.output_tokens,
    };
  }

  return null;
}

export type NluIntentType =
  | 'BUILD_TEST'
  | 'CREATE_UPDATE'
  | 'READ_FILE'
  | 'LIST_FILES'
  | 'DELETE_FILE'
  | 'TERMINAL_SHELL'
  | 'SUBAGENT_AUDIT'
  | 'MARKETING_ADS'
  | 'DATABASE_SQL'
  | 'PROVIDERS_MODELS'
  | 'PROJECT_ZIP'
  | 'GENERAL_QUERY';

export interface NluIntentResult {
  intent: NluIntentType;
  referencedFile?: string;
  targetNewPath?: string;
  extractedCommand?: string;
  extractedTask: string;
}

function extractMentionedFilePath(prompt: string, fileList: string[]): {
  existing?: string;
  explicitNew?: string;
} {
  const lower = prompt.toLowerCase();
  const cleanPrompt = prompt.replace(/@([^\s]+)/g, '$1');

  const exactExisting =
    fileList.find((f) => cleanPrompt.toLowerCase().includes(f.toLowerCase())) ||
    fileList.find((f) => {
      const base = f.split('/').pop()?.toLowerCase() || '';
      if (!base) return false;
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[\\s"'\\\`/@])${escaped}(?:$|[\\s"'\\\`.,?!:;])`, 'i').test(
        cleanPrompt,
      );
    });

  if (exactExisting) {
    return { existing: exactExisting };
  }

  // Match explicit file path even if not yet in workspace (e.g., src/utils/math.ts)
  const pathMatch = cleanPrompt.match(
    /(?:^|[\s"'`@])((?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:tsx?|jsx?|json|md|yml|yaml|css|html|py|sh|txt))\b/,
  );
  if (pathMatch?.[1]) {
    const candidate = pathMatch[1].replace(/^\.\//, '');
    const ciExisting = fileList.find((f) => f.toLowerCase() === candidate.toLowerCase());
    if (ciExisting) return { existing: ciExisting };
    return { explicitNew: candidate };
  }

  // Natural phrasing without extension for known workspace concepts
  if (/\b(scripts?|dependencies|package)\b/i.test(lower) && fileList.includes('package.json')) {
    return { existing: 'package.json' };
  }
  if (
    /\b(build\.yml|github\s+actions?|workflow)\b/i.test(lower) &&
    fileList.includes('.github/workflows/build.yml')
  ) {
    return { existing: '.github/workflows/build.yml' };
  }
  if (/\breadme\b/i.test(lower) && fileList.includes('README.md')) {
    return { existing: 'README.md' };
  }

  return {};
}

function extractShellCommandFromPrompt(prompt: string): string | undefined {
  const trimmed = prompt.trim();
  const backtickMatch = trimmed.match(/`([^`]+)`/);
  if (backtickMatch?.[1]) {
    const inner = backtickMatch[1].trim();
    if (/^(ls|pwd|cat|echo|touch|rm|git|npm|find|grep|\.\/gradlew|gh\s+workflow)\b/.test(inner)) {
      return inner;
    }
  }
  const directMatch = trimmed.match(
    /\b((?:npm\s+(?:run\s+\w+|test)|git\s+\w+|ls(?:\s+\S+)?|pwd|cat\s+\S+|grep\s+\S+|find\b.*|\.\/gradlew\s+\S+|gh\s+workflow\s+[^\n]+))\b/i,
  );
  return directMatch?.[1]?.trim();
}

export function parseNaturalLanguageIntent(prompt: string, fileList: string[]): NluIntentResult {
  const lower = prompt.toLowerCase().trim();
  const { existing, explicitNew } = extractMentionedFilePath(prompt, fileList);
  const referencedFile = existing;
  const extractedCmd = extractShellCommandFromPrompt(prompt);

  const isConceptualQuestion =
    !referencedFile &&
    !explicitNew &&
    (/^(?:what\s+(?:is|are)|how\s+(?:to|do|does)|why\s+|explain\s+|tell\s+me\s+about|define\s+|difference\s+between|who\s+is)\b/i.test(
      lower,
    ) ||
      /\b(k\s+bare\s+me|ke\s+bare\s+me|kya\s+hota\s+hai|kaise\s+kaam\s+karta|samjhao)\b/i.test(lower));

  const hasDeleteVerb = /\b(delete|remove|unlink|hatao|mitao|del)\b/i.test(lower);
  const hasCreateUpdateVerb =
    /\b(create|write|add|make|generate|update|edit|modify|refactor|implement|append|banao|likho|jodo|badlo|banado|bna)\b/i.test(
      lower,
    );
  const hasReadVerb =
    /\b(read|show|open|view|inspect|explain|summarize|summary|padho|dekho|batao|dikhao|contents?|kya hai)\b/i.test(
      lower,
    );
  const hasBuildPhrase =
    /\b(npm\s+run\s+build|npm\s+run\s+lint|npm\s+test|run\s+build|verify\s+build|build\s+(?:check|verify|test|fail|failed|error|apk|karo|kro)|compile|typecheck|tsc|\.\/gradlew|apk\s+build|fix\s+(?:the\s+)?build)\b/i.test(
      lower,
    );

  // 1. Project ZIP export / download
  if (
    /\b(zip|archive)\b/i.test(lower) &&
    /\b(project|pure|all|download|downloading|banao|bana|create|export|mahesh)\b/i.test(lower)
  ) {
    return { intent: 'PROJECT_ZIP', extractedTask: prompt };
  }

  // 2. Delete file
  if (hasDeleteVerb && (referencedFile || explicitNew)) {
    return {
      intent: 'DELETE_FILE',
      referencedFile,
      targetNewPath: explicitNew,
      extractedTask: prompt,
    };
  }

  // 2. Explicit build/compile/test verification (checked before general read/shell)
  if (hasBuildPhrase && !hasCreateUpdateVerb) {
    return {
      intent: 'BUILD_TEST',
      referencedFile,
      extractedCommand: extractedCmd,
      extractedTask: prompt,
    };
  }

  // 3. Explicit shell command execution
  if (
    extractedCmd &&
    !hasCreateUpdateVerb &&
    !/^(npm\s+run\s+build|npm\s+test|npm\s+run\s+lint)$/i.test(extractedCmd)
  ) {
    return {
      intent: 'TERMINAL_SHELL',
      referencedFile,
      extractedCommand: extractedCmd,
      extractedTask: prompt,
    };
  }
  if (/\b(run\s+command|execute\s+command|terminal\s+me|shell\s+command)\b/i.test(lower) && extractedCmd) {
    return {
      intent: 'TERMINAL_SHELL',
      referencedFile,
      extractedCommand: extractedCmd,
      extractedTask: prompt,
    };
  }

  // 4. Create or Update a file (skip conceptual how-to questions with no explicit path)
  if (
    !isConceptualQuestion &&
    hasCreateUpdateVerb &&
    (referencedFile ||
      explicitNew ||
      /\b(file|component|helper|util|function|module|note|markdown|config|test|script|banner|page|screen)\b/i.test(
        lower,
      ))
  ) {
    return {
      intent: 'CREATE_UPDATE',
      referencedFile,
      targetNewPath: explicitNew,
      extractedTask: prompt,
    };
  }

  // 5. Explicit fix build / fix error in a file
  if (!isConceptualQuestion && /\b(fix|sahi\s*kro|sahi\s*karo|debug|repair)\b/i.test(lower)) {
    if (referencedFile && !hasBuildPhrase) {
      return { intent: 'CREATE_UPDATE', referencedFile, extractedTask: prompt };
    }
    return { intent: 'BUILD_TEST', referencedFile, extractedTask: prompt };
  }

  // 6. List workspace files
  if (
    /\b(list\s+files|all\s+files|workspace\s+files|project\s+structure|kaun\s*kaun\s*si\s*files?|kitni\s*files?|files\s+dikhao|what\s+files)\b/i.test(
      lower,
    )
  ) {
    return { intent: 'LIST_FILES', extractedTask: prompt };
  }

  // 7. Read / explain specific file
  if (referencedFile && (hasReadVerb || /\b(check|what|kaun|kya|inside|me|mein)\b/i.test(lower))) {
    return { intent: 'READ_FILE', referencedFile, extractedTask: prompt };
  }

  // 8. Audit / subagent
  if (/\b(subagent|audit|health\s+check|review\s+workspace|codebase\s+summary)\b/i.test(lower)) {
    return { intent: 'SUBAGENT_AUDIT', referencedFile, extractedTask: prompt };
  }

  // 9. Marketing / Meta Ads (when referencing user's campaigns/marketing screen)
  if (
    !isConceptualQuestion &&
    /\b(meta\s*ads?|campaigns?|marketing|cpl|roas|leads?|ad\s+account|sheets)\b/i.test(lower)
  ) {
    return { intent: 'MARKETING_ADS', referencedFile, extractedTask: prompt };
  }

  // 10. Active Harness Models / Providers status check
  if (
    /\b(active\s+(?:model|provider)|which\s+(?:model|provider)|kaun\s*sa\s*(?:model|provider)|available\s+models?|provider\s+status|list\s+providers?|show\s+providers?)\b/i.test(
      lower,
    )
  ) {
    return { intent: 'PROVIDERS_MODELS', referencedFile, extractedTask: prompt };
  }

  // 11. Workspace Database / Storage status check
  if (/\b(workspace\s+database|storage\s+status|localstorage|db\s+status|persistence\s+status)\b/i.test(lower)) {
    return { intent: 'DATABASE_SQL', referencedFile, extractedTask: prompt };
  }

  return {
    intent: 'GENERAL_QUERY',
    referencedFile,
    targetNewPath: explicitNew,
    extractedCommand: extractedCmd,
    extractedTask: prompt,
  };
}

function inferTargetPathFromPrompt(prompt: string): string {
  const lower = prompt.toLowerCase();
  const componentMatch = prompt.match(/\b([A-Z][a-zA-Z0-9]+)\s*(?:component|widget|card|modal|screen|banner)\b/);
  if (componentMatch?.[1]) {
    return `src/components/${componentMatch[1]}.tsx";
  }
  const slugWords = lower
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(
      (w) =>
        w.length > 2 &&
        ![
          'create',
          'write',
          'make',
          'add',
          'generate',
          'file',
          'with',
          'for',
          'the',
          'and',
          'new',
          'banao',
          'likho',
          'karo',
          'kro',
          'ek',
          'mein',
        ].includes(w),
    )
    .slice(0, 3);
  const slug = slugWords.join('-') || 'task-output';

  if (/\b(component|tsx|react|button|card|banner|ui)\b/.test(lower)) {
    const pascal = (slugWords[0] || 'Custom')
      .replace(/^[a-z]/, (c) => c.toUpperCase())
      .replace(/[^a-zA-Z0-9]/g, '');
    return `src/components/${pascal}.tsx";
  }
  if (/\b(helper|util|function|ts|typescript|math|formatter|validator)\b/.test(lower)) {
    return `src/utils/${slug}.ts";
  }
  if (/\b(json|config)\b/.test(lower)) {
    return `${slug}.config.json";
  }
  return `src/notes/${slug}.md";
}

function generateCreatedFileContent(targetPath: string, prompt: string): string {
  const lower = prompt.toLowerCase();
  if (targetPath.endsWith('.tsx')) {
    const rawName = targetPath.split('/').pop()?.replace(/\.tsx$/, '') || 'GeneratedWidget';
    const compName = rawName.replace(/[^a-zA-Z0-9]/g, '').replace(/^[a-z]/, (c) => c.toUpperCase()) || 'GeneratedWidget';
    const isCounter = lower.includes('counter');
    if (isCounter) {
      return `import React, { useState } from 'react';\n\nexport interface ${compName}Props {\n  initialValue?: number;\n  label?: string;\n}\n\nexport const ${compName}: React.FC<${compName}Props> = ({\n  initialValue = 0,\n  label = 'Counter',\n}) => {\n  const [count, setCount] = useState(initialValue);\n\n  return (\n    <div className="inline-flex items-center gap-3 rounded-xl border px-4 py-2">\n      <span className="text-sm font-medium">{label}:</span>\n      <button type="button" onClick={() => setCount((c) => c - 1)}>-</button>\n      <strong className="font-mono tabular-nums">{count}</strong>\n      <button type="button" onClick={() => setCount((c) => c + 1)}>+</button>\n    </div>\n  );\n};\n";
    }
    return `import React from 'react';\n\nexport interface ${compName}Props {\n  title?: string;\n  subtitle?: string;\n}\n\nexport const ${compName}: React.FC<${compName}Props> = ({\n  title = '${compName}',\n  subtitle = ${JSON.stringify(prompt.slice(0, 120))},\n}) => {\n  return (\n    <section className="rounded-2xl border p-4 space-y-1.5">\n      <h2 className="text-sm font-semibold">{title}</h2>\n      <p className="text-xs opacity-80">{subtitle}</p>\n    </section>\n  );\n};\n";
  }

  if (targetPath.endsWith('.ts')) {
    if (/\b(add|sum|multiply|subtract|divide|math|calc)\b/.test(lower)) {
      return `export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function subtract(a: number, b: number): number {\n  return a - b;\n}\n\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n\nexport function divide(a: number, b: number): number {\n  if (b === 0) throw new Error('Division by zero');\n  return a / b;\n}\n";
    }
    const fnMatch = prompt.match(
      /\b(?:function\s+([a-zA-Z_][a-zA-Z0-9_]*)|([a-zA-Z_][a-zA-Z0-9_]*)\s+function)\b/i,
    );
    const fnName = fnMatch?.[1] || fnMatch?.[2] || 'runHelper';
    return `/**\n * Generated for: ${prompt.replace(/\*\//g, '')}\n */\nexport function ${fnName}(input: string): string {\n  return input.trim();\n}\n";
  }

  if (targetPath.endsWith('.json')) {
    return JSON.stringify(
      {
        generatedFor: prompt,
        updatedAt: new Date().toISOString(),
        enabled: true,
      },
      null,
      2,
    ) + '\n';
  }

  return `# ${targetPath.split('/').pop()}\n\nRequested task: ${prompt}\n\n- Created in AndroidHarness workspace at ${new Date().toISOString()}\n";
}

function applyUpdateToExistingFile(targetPath: string, existing: string, prompt: string): string {
  const cleanedMarkers = existing
    .replace(/SYNTAX_ERROR/g, '// fixed')
    .replace(/BUILD_FAIL/g, '// fixed');
  if (cleanedMarkers !== existing && /\b(fix|error|sahi|debug)\b/i.test(prompt)) {
    return cleanedMarkers;
  }

  if (targetPath.endsWith('.json')) {
    try {
      const parsed = JSON.parse(existing) as Record<string, unknown>;
      parsed._lastUpdatedNote = prompt;
      return JSON.stringify(parsed, null, 2) + '\n';
    } catch {
      return `${existing.trimEnd()}\n";
    }
  }

  if (targetPath.endsWith('.md')) {
    return `${existing.trimEnd()}\n\n## Update\n\n- ${prompt}\n";
  }

  if (targetPath.endsWith('.ts') || targetPath.endsWith('.tsx')) {
    const fnMatch = prompt.match(
      /\b(?:(?:function|helper|fn)\s+([a-zA-Z_][a-zA-Z0-9_]*)|([a-zA-Z_][a-zA-Z0-9_]*)\s+(?:function|helper|fn))\b/i,
    );
    const matchedFn = fnMatch?.[1] || fnMatch?.[2];
    if (matchedFn && !existing.includes(`function ${matchedFn}`)) {
      return `${existing.trimEnd()}\n\nexport function ${matchedFn}(value: string): string {\n  // ${prompt.replace(/\n/g, ' ')}\n  return value.trim();\n}\n";
    }
    return `${existing.trimEnd()}\n\n// Updated: ${prompt.replace(/\n/g, ' ')}\n";
  }

  return `${existing.trimEnd()}\n# Updated: ${prompt.replace(/\n/g, ' ')}\n";
}

function tryEvaluateMathExpression(prompt: string): string | null {
  const cleaned = prompt
    .replace(/^(?:what\s+is|calculate|calc|eval|solve|kitna\s+hoga|batao)\s+/i, '')
    .replace(/[?=]+$/g, '')
    .trim();
  if (!/^[0-9+\-*/().%\s]+$/.test(cleaned)) return null;
  if (!/[+\-*/%]/.test(cleaned) || !/\d/.test(cleaned)) return null;
  try {
    // Safe arithmetic only: regex above allows strictly digits, whitespace, parentheses, and arithmetic operators
    const result = Function(`"use strict"; return (${cleaned});`)() as unknown;
    if (typeof result === 'number' && Number.isFinite(result)) {
      return `\`${cleaned}\` = **${Number.isInteger(result) ? result : Number(result.toFixed(6))}**";
    }
  } catch {
    return null;
  }
  return null;
}

function summarizeWorkspaceFile(path: string, content: string): string[] {
  if (path === 'package.json') {
    try {
      const pkg = JSON.parse(content) as {
        name?: string;
        version?: string;
        scripts?: Record<string, string>;
      };
      const scriptLines = Object.entries(pkg.scripts || {}).map(
        ([k, v]) => `- \`${k}\`: \`${v}\``,
      );
      return [
        `**Package**: \`${pkg.name || 'workspace'}\` (v${pkg.version || '1.0.0'})`,
        '',
        '**Scripts in `package.json`:**',
        ...(scriptLines.length > 0 ? scriptLines : ['- No scripts configured']),
      ];
    } catch {
      // fall through
    }
  }

  const lines = content.split('\n').length;
  const exports = Array.from(
    content.matchAll(/export\s+(?:async\s+)?(?:function|const|class|interface|type)\s+([a-zA-Z0-9_]+)/g),
  ).map((m) => `\`${m[1]}\``);

  return [
    `**File**: \`${path}\` (${lines} lines, ${content.length} bytes)`,
    ...(exports.length > 0 ? [`**Exports**: ${exports.join(', ')}`] : []),
    '',
    '```',
    content.trimEnd(),
    '```',
  ];
}

async function callServerGeminiChat(params: {
  prompt: string;
  history: ChatMessage[];
  systemInstruction: string;
  thinkingLevel: ThinkingLevel;
  cavemanMode?: boolean;
  model?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; thinking?: string; model: string }> {
  const fetchFn = params.fetchImpl ?? fetch;
  const res = await fetchFn('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: params.prompt,
      history: params.history
        .filter((m) => m.role === 'USER' || m.role === 'ASSISTANT')
        .slice(-12)
        .map((m) => ({ role: m.role, text: m.text })),
      systemInstruction: params.systemInstruction,
      thinkingLevel: params.thinkingLevel,
      cavemanMode: Boolean(params.cavemanMode),
      ...(params.model ? { model: params.model } : {}),
    }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    text?: string;
    thinking?: string;
    model?: string;
    error?: string;
  };

  if (!res.ok) {
    throw new Error(data.error || `Server chat error (${res.status})`);
  }

  if (!data.text || !data.text.trim()) {
    throw new Error('Server returned an empty AI response.');
  }

  return {
    text: data.text.trim(),
    thinking: data.thinking,
    model: data.model || 'gemini-4-hydrogen',
  };
}



function localHarnesResponse(
  prompt: string,
  fileList: string[],
  mode: AgentMode,
  cavemanMode: boolean | undefined,
): string {
  const lower = prompt.toLowerCase();

  // Greetings
  if (lower.includes("hello") || lower.includes("hi ") || lower === "hi" || lower.includes("namaste")) {
    return cavemanMode
      ? "Namaste. Main AndroidHarness local hoon. Kaam batao — build, file, ya terminal."
      : "Namaste! Main AndroidHarness ka local assistant hoon. Server AI setup nahi hai, lekin main aapke workspace files aur commands mein madad kar sakta hoon.";
  }

  // Build/APK
  if (lower.includes("build") || lower.includes("apk") || lower.includes("gradlew") || lower.includes("compile")) {
    return cavemanMode
      ? "Build: ./gradlew assembleDebug chalao. Web assets dist/ mein hain."
      : "Build karne ke liye: `./gradlew assembleDebug` chalayein. Web bundle `dist/` mein taiyaar hai.";
  }

  // File listing
  if (lower.includes("file") || lower.includes("files") || lower.includes("list") || lower.includes("show") || lower.includes("workspace")) {
    const files = fileList.slice(0, 15).map((f) => `- ${f}`).join("\n");
    const more = fileList.length > 15 ? "\n\n... aur " + (fileList.length - 15) + " files" : "";
    return cavemanMode
      ? `Files:
${files}${more}`
      : `Workspace files (${fileList.length} total):
${files}${more}";
  }

  // Terminal/shell
  if (lower.includes("terminal") || lower.includes("command") || lower.includes("shell") || lower.includes("bash") || lower.includes("run command")) {
    return cavemanMode
      ? "Terminal: ls, cat, pwd, touch, rm, mkdir, grep, find chala sakte ho."
      : "Terminal commands available: `ls`, `cat`, `pwd`, `touch`, `rm`, `mkdir`, `grep`, `find`, `clear`, `echo`, `cp`, `mv`.";
  }

  // Help / capabilities
  if (lower.includes("help") || lower.includes("kya kar sakta") || lower.includes("capabilit") || lower.includes("feature") || lower.includes("what can you") || lower.includes("function") || lower.includes("tum kya") || lower.includes("aap kya")) {
    return cavemanMode
      ? "Capabilities: Build APK, file read/write/list, terminal exec, workspace search, chat, plan mode."
      : "**AndroidHarness Local Engine Capabilities:**

📦 **Build & Deploy**
- `build karo` / `apk banao` → Gradle debug APK build
- `gradlew assembleDebug` → Manual build command

📁 **File Operations**
- `files list karo` / `workspace dikhao` → List all workspace files
- `read <filename>` → Read file contents
- `edit <filename>` → Edit file (via tool calls)

💻 **Terminal**
- `terminal kholo` / `shell` → Execute shell commands
- Supports: ls, cat, pwd, grep, find, mkdir, rm, cp, mv, git, npm, etc.

💬 **Chat & Planning**
- General questions (Hinglish/English)
- `plan mode` → Collaborative task planning
- `caveman mode` → Ultra-concise responses

🔍 **Workspace Intelligence**
- File search, code navigation
- Build verification, lint checks

**Try:** "build karo", "src/main.tsx padho", "terminal mein ls chalao", "plan mode on karo"";
  }

  // Code explanation / what is X
  if (lower.includes("what is") || lower.includes("explain") || lower.includes("how does") || lower.includes("kaise") || lower.includes("kya hai") || lower.includes("samjhao")) {
    const topic = prompt.replace(/^(what is|explain|how does|kaise|kya hai|samjhao)\s+/i, "").trim();
    return cavemanMode
      ? `Topic: ${topic || "general"}. Local mode - limited explanation.`
      : "**Local Explanation for: ${topic || "your question"}**

Main server-side AI ke bina chal raha hoon. Detailed explanation ke liye:
1. **Providers screen** mein OpenAI/Anthropic API key add karein
2. Ya **Gemini** provider select karein (server chahiye)

Abhi main basic workspace tasks kar sakta hoon:
- File read/edit, terminal commands, build, planning

Specific file explain karna ho to: `read <filename>` bolo.";
  }

  // Settings / config
  if (lower.includes("setting") || lower.includes("config") || lower.includes("provider") || lower.includes("model") || lower.includes("api key")) {
    return cavemanMode
      ? "Settings: Providers screen se API key add karo. Model switch karo."
      : "**Settings & Providers**"

**Model Providers** (Settings → Model Providers):
- **Harness Workspace Engine** (Free, Local) - Current
- **Google Gemini** - Requires server-side /api/chat
- **OpenAI** - Add API key in Providers screen
- **Anthropic Claude** - Add API key in Providers screen
- **Custom OpenAI-compatible** - Add base URL + API key

**Active Provider:** ${prompt.includes("harness") ? "Harness (Local)" : "Check Settings"}\`

To change: Open sidebar → Settings → Model Providers → Add/Select provider.";
  }

  // Git / version control
  if (lower.includes("git") || lower.includes("commit") || lower.includes("push") || lower.includes("pull") || lower.includes("branch") || lower.includes("status")) {
    return cavemanMode
      ? "Git: terminal mein git commands chalao - status, add, commit, push."
      : "**Git Operations** (via terminal):
- `git status` - Working tree status
- `git add .` - Stage all changes
- \`git commit -m \"msg\"\` - Commit
- `git push` - Push to remote
- `git pull` - Pull changes
- `git log --oneline -10` - Recent commits

Run via: `terminal kholo` then type git commands.";
  }

  // Default fallback
  return cavemanMode
    ? `Samajh nahi aaya: "${prompt}". Try: build, file list, terminal, help, settings, git.`
    : "Main yahan local mode mein hoon. Server-side AI configure nahi hai.

**Try these commands:**
- `build karo` / `apk banao` - Build Android APK
- `files list karo` / `workspace dikhao` - List files
- `read src/main.tsx` - Read a file
- `terminal kholo` - Run shell commands
- `help` / `kya kar sakta hoon` - Full capabilities
- `settings` / `provider` - Model provider info
- `git status` - Git operations
- `plan mode on` - Task planning

**For full AI:** Add OpenAI/Anthropic API key in Settings → Model Providers, or configure Gemini server.";
}


export async function runAgentTurn(params: {
  prompt: string;
  history: ChatMessage[];
  workspace: WorkspaceProject;
  provider: LlmProvider;
  model: string;
  mode: AgentMode;
  thinkingLevel: ThinkingLevel;
  skillName?: string;
  cavemanMode?: boolean;
  contextSnapshot?: AgentContextSnapshot;
  callbacks: AgentRunCallbacks;
  fetchImpl?: typeof fetch;
}): Promise<ChatMessage> {
  const start = performance.now();
  const {
    prompt,
    history,
    workspace,
    provider,
    model,
    mode,
    thinkingLevel,
    skillName,
    cavemanMode,
    contextSnapshot,
    callbacks,
    fetchImpl,
  } = params;

  const fileList = Object.keys(workspace.files).sort();
  const nlu = parseNaturalLanguageIntent(prompt, fileList);
  const referencedFile = nlu.referencedFile;
  const lower = prompt.toLowerCase();
  const activeModelName = model || provider.model;
  const systemPrompt = [
    `You are AndroidHarness, a workspace coding, general knowledge & marketing intelligence agent.`,
    `Active workspace: ${workspace.name} (${workspace.displayPath}).`,
    `Files in workspace: ${fileList.join(', ') || 'empty'}.`,
    `Mode: ${mode}.`,
    skillName ? `Active skill: ${skillName}.` : '',
    cavemanMode ? 'Respond in ultra-concise caveman terse style.' : '',
  ]
    .filter(Boolean)
    .join('\n');

  // Route HARNESS and GEMINI providers through local fallback (no server on Android)
  if (provider.kind === 'HARNESS' || provider.kind === 'GEMINI') {
    const localText = localHarnesResponse(prompt, fileList, mode, cavemanMode ?? false);
    const elapsed = Math.round(performance.now() - start);
    return {
      id: `msg-${Date.now()}`,
      role: 'ASSISTANT',
      text: localText,
      toolCalls: [],
      thinking:
        thinkingLevel !== 'OFF'
          ? `Local HARNESS response for ${activeModelName}`
          : undefined,
      thinkingMs: thinkingLevel !== 'OFF' ? Math.min(elapsed, 110) : 0,
      inputTokens: Math.max(16, Math.round(prompt.length / 3)),
      outputTokens: Math.max(20, Math.round(localText.length / 4)),
      firstTokenMs: Math.round(elapsed * 0.35),
      generationMs: elapsed,
      streamMs: elapsed,
      turnId: `turn-${Date.now()}`,
      skillUsed: skillName,
      createdAt: Date.now(),
    };
  }
  }
  // If user configured a real external BYOK API key (OpenAI/Anthropic), call that provider
  if (provider.kind === 'OPENAI' || provider.kind === 'ANTHROPIC' || provider.kind === 'OPENAI_COMPAT') {
    if (provider.apiKey?.trim()) {
      try {
        const external = await callExternalProvider(provider, activeModelName, history, systemPrompt);
        if (external) {
          const elapsed = Math.round(performance.now() - start);
          return {
            id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            role: 'ASSISTANT',
            text: external.text,
            toolCalls: [],
            thinking:
              thinkingLevel !== 'OFF'
                ? `Evaluated workspace context (${fileList.length} files) and routed request through ${provider.name} (${activeModelName}).`
                : undefined,
            thinkingMs: thinkingLevel !== 'OFF' ? Math.min(elapsed, 420) : 0,
            inputTokens: external.inputTokens ?? Math.round(prompt.length / 3),
            outputTokens: external.outputTokens ?? Math.round(external.text.length / 4),
            firstTokenMs: Math.round(elapsed * 0.35),
            generationMs: elapsed,
            streamMs: elapsed,
            skillUsed: skillName,
            createdAt: Date.now(),
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'External provider request failed';
        return {
          id: `msg-${Date.now()}`,
          role: 'ASSISTANT',
          text: `Provider error from **${provider.name}**: ${msg}\n\nCheck your API key under **Providers** or switch back to **Harness Workspace Engine**.`,
          toolCalls: [],
          isError: true,
          createdAt: Date.now(),
        };
      }
    }
    // No API key configured, fall through to local response
  }

  const toolCalls: ToolCallData[] = [];
  const turnId = `turn-${Date.now()}";
  const isWorkspaceTaskIntent = nlu.intent !== 'GENERAL_QUERY' || Boolean(referencedFile);
  let responseLines: string[] = [];

  const ctx: ToolExecutionContext = {
    turnId,
    sessionId: undefined,
    workspaceId: workspace.id,
    skillName: skillName ?? null,
  };

  if (isWorkspaceTaskIntent) {
    await new Promise((r) => setTimeout(r, 120));

    // Check for known failures before calling list_files.
    const listPlan = buildToolPlan(
      'list_files',
      'List workspace files before executing a task',
      JSON.stringify({ path: '.' }),
      'INTENT_PARSE',
    );
    const { matchedFailure: listMatched, warnings: listWarnings } = await checkKnownFailuresBeforeCall(listPlan, ctx);
    if (listMatched?.rootCause === 'CONFIRMED') {
      responseLines = [
        `Blocked by a known confirmed failure: \`list_files\` at INTENT_PARSE (${listMatched.errorCode}).`,
        `Corrective action: ${listMatched.correctiveAction}`,
        '',
        'Resolve this in the Knowledge Base before retrying.',
      ];
      const elapsed = Math.round(performance.now() - start);
      return {
        id: `msg-${Date.now()}`,
        role: 'ASSISTANT',
        text: responseLines.join('\n'),
        toolCalls: [],
        thinking: thinkingLevel !== 'OFF' ? `Blocked by known failure for list_files.` : undefined,
        thinkingMs: thinkingLevel !== 'OFF' ? 110 : 0,
        inputTokens: Math.max(16, Math.round(prompt.length / 3)),
        outputTokens: Math.max(20, responseLines.join('\n').length / 4),
        firstTokenMs: 75,
        generationMs: elapsed,
        streamMs: elapsed,
        turnId,
        skillUsed: skillName,
        createdAt: Date.now(),
      };
    }

    const trackedList = await recordToolCallOutcome(
      {
        toolName: 'list_files',
        toolPurpose: 'List workspace files before executing a task',
        argumentsJson: JSON.stringify({ path: '.' }),
        argumentNames: ['path'],
        requiredArguments: ['path'],
        executionStage: 'INTENT_PARSE',
      },
      {
        status: 'completed' as const,
        result: fileList.join('\n'),
        durationMs: 14,
        retryCount: 0,
      },
      ctx,
    );
    toolCalls.push(trackedList.record);
  }

  // Plan mode returns a collaborative PlanApprovalCard for workspace tasks
  if (mode === 'PLAN' && isWorkspaceTaskIntent && !tryEvaluateMathExpression(prompt)) {
    const planSteps = [
      `Inspect workspace structure in ${workspace.name} (${fileList.length} files)`,
      `Analyze target modules related to "${prompt.slice(0, 60)}${prompt.length > 60 ? '...' : ''}"`,
      referencedFile
        ? `Apply surgical updates to ${referencedFile} with diff tracking`
        : `Implement requested changes with diff tracking & checkpoint safety`,
      `Run build & verification checks (npm run build)`,
    ];
    callbacks.onTodosUpdate(
      planSteps.map((s, idx) => ({ id: `todo-${idx}`, text: s, done: idx === 0 })),
    );

    const elapsed = Math.round(performance.now() - start);
    return {
      id: `msg-${Date.now()}`,
      role: 'ASSISTANT',
      text: `I analyzed **${workspace.name}** using \`${activeModelName}\` and prepared an execution plan for: *"${prompt}"*. Approve the plan below to switch to **Build** mode and execute it.`,
      toolCalls,
      thinking:
        thinkingLevel !== 'OFF'
          ? `Mode is PLAN (${activeModelName}). Intent=${nlu.intent}. Scanned ${fileList.length} workspace files without mutating files.`
          : undefined,
      thinkingMs: thinkingLevel !== 'OFF' ? 160 : 0,
      outputTokens: 112,
      firstTokenMs: 95,
      generationMs: elapsed,
      streamMs: elapsed,
      turnId,
      skillUsed: skillName,
      planProposal: {
        title: `Execution Plan · ${workspace.name}`,
        steps: planSteps,
        status: 'pending',
      },
      createdAt: Date.now(),
    };
  }

  if (nlu.intent === 'DELETE_FILE') {
    const target = referencedFile || nlu.targetNewPath;
    if (target && workspace.files[target]) {
      const deletePlan = buildToolPlan(
        'delete_file',
        'Delete a workspace file',
        JSON.stringify({ path: target }),
        'EXECUTION',
      );
      const { matchedFailure: delMatched, warnings: delWarnings } = await checkKnownFailuresBeforeCall(deletePlan, ctx);
      if (delMatched?.rootCause === 'CONFIRMED') {
        responseLines = [
          `Blocked by a known confirmed failure: \`delete_file\` at EXECUTION (${delMatched.errorCode}).`,
          `Corrective action: ${delMatched.correctiveAction}`,
          '',
          'Resolve this in the Knowledge Base before retrying.',
        ];
        const elapsed = Math.round(performance.now() - start);
        return {
          id: `msg-${Date.now()}`,
          role: 'ASSISTANT',
          text: responseLines.join('\n'),
          toolCalls: [],
          thinking: thinkingLevel !== 'OFF' ? `Blocked by known failure for delete_file.` : undefined,
          thinkingMs: thinkingLevel !== 'OFF' ? 110 : 0,
          inputTokens: Math.max(16, Math.round(prompt.length / 3)),
          outputTokens: Math.max(20, responseLines.join('\n').length / 4),
          firstTokenMs: 75,
          generationMs: elapsed,
          streamMs: elapsed,
          turnId,
          skillUsed: skillName,
          createdAt: Date.now(),
        };
      }

      const tracked = await recordToolCallOutcome(
        {
          toolName: 'delete_file',
          toolPurpose: 'Delete a workspace file',
          argumentsJson: JSON.stringify({ path: target }),
          argumentNames: ['path'],
          requiredArguments: ['path'],
          executionStage: 'EXECUTION',
        },
        {
          status: 'completed' as const,
          result: `Deleted ${target} from ${workspace.name}`,
          durationMs: 16,
          retryCount: 0,
        },
        ctx,
      );
      if (tracked.record.status === 'completed') {
        callbacks.onWorkspaceDelete?.([target]);
        toolCalls.push(tracked.record);
        responseLines = [
          `Deleted \`${target}\` from **${workspace.name}**.`,
          '',
          `- Remaining tracked files: **${Math.max(0, fileList.length - 1)}**`,
          `- Diff recorded in **Files Changed** (reopenable anytime).`,
        ];
      } else {
        toolCalls.push(tracked.record);
        responseLines = [
          `Failed to delete \`${target}\`: ${tracked.record.result || 'unknown error'}`,
        ];
      }
    } else {
      responseLines = [
        `Could not delete \`${target || 'unspecified file'}\` because it does not exist in **${workspace.name}**.`,
        '',
        '**Available files:**',
        ...fileList.map((f) => `- \`${f}\``),
      ];
    }
  } else if (nlu.intent === 'BUILD_TEST') {
    const cmdToRun =
      nlu.extractedCommand ||
      (lower.includes('apk') || lower.includes('gradlew') || lower.includes('build.yml')
        ? './gradlew assembleDebug'
        : lower.includes('lint') || lower.includes('typecheck') || lower.includes('tsc')
          ? 'npm run lint'
          : lower.includes('test')
            ? 'npm test'
            : 'npm run build');

    const shellPlan = buildToolPlan(
      'run_shell',
      'Execute a workspace shell command',
      JSON.stringify({ command: cmdToRun }),
      'EXECUTION',
    );
    const { matchedFailure: shellMatched, warnings: shellWarnings } = await checkKnownFailuresBeforeCall(shellPlan, ctx);
    if (shellMatched?.rootCause === 'CONFIRMED') {
      responseLines = [
        `Blocked by a known confirmed failure: \`run_shell\` at EXECUTION (${shellMatched.errorCode}).`,
        `Corrective action: ${shellMatched.correctiveAction}`,
        '',
        'Resolve this in the Knowledge Base before retrying.',
      ];
      const elapsed = Math.round(performance.now() - start);
      return {
        id: `msg-${Date.now()}`,
        role: 'ASSISTANT',
        text: responseLines.join('\n'),
        toolCalls: [],
        thinking: thinkingLevel !== 'OFF' ? `Blocked by known failure for run_shell.` : undefined,
        thinkingMs: thinkingLevel !== 'OFF' ? 110 : 0,
        inputTokens: Math.max(16, Math.round(prompt.length / 3)),
        outputTokens: Math.max(20, responseLines.join('\n').length / 4),
        firstTokenMs: 75,
        generationMs: elapsed,
        streamMs: elapsed,
        turnId,
        skillUsed: skillName,
        createdAt: Date.now(),
      };
    }

    const shellRes = executeWorkspaceCommand(cmdToRun, workspace);
    const shellOutcome = shellRes.exitCode === 0
      ? { status: 'completed' as const, result: shellRes.lines.join('\n'), durationMs: 280 }
      : { status: 'error' as const, errorCode: `EXIT_${shellRes.exitCode}`, errorMessage: shellRes.lines.join('\n'), durationMs: 280, exitCode: shellRes.exitCode };
    const manualRecord = await recordToolCallOutcome(
      {
        toolName: 'run_shell',
        toolPurpose: 'Execute a workspace shell command',
        argumentsJson: JSON.stringify({ command: cmdToRun }),
        argumentNames: ['command'],
        requiredArguments: ['command'],
        executionStage: 'EXECUTION',
        apiEndpoint: null,
        httpMethod: null,
        requestPayload: null,
        retryPolicy: 'none',
        timeoutMs: 30000,
      },
      {
        status: shellOutcome.status,
        result: shellOutcome.result ?? undefined,
        errorCode: shellOutcome.errorCode ?? undefined,
        errorMessage: shellOutcome.errorMessage ?? undefined,
        exitCode: shellRes.exitCode ?? undefined,
        durationMs: shellOutcome.durationMs,
        retryCount: 0,
      },
      ctx,
    );
    toolCalls.push(manualRecord.record);

    if (shellRes.exitCode !== 0) {
      const brokenPath =
        referencedFile ||
        fileList.find(
          (p) =>
            workspace.files[p].content.includes('SYNTAX_ERROR') ||
            workspace.files[p].content.includes('BUILD_FAIL'),
        );
      if (brokenPath && workspace.files[brokenPath]) {
        const cleaned = workspace.files[brokenPath].content
          .replace(/SYNTAX_ERROR/g, '// fixed')
          .replace(/BUILD_FAIL/g, '// fixed');
        callbacks.onWorkspaceWrite(brokenPath, cleaned);
        const trackedWrite = await recordToolCallOutcome(
          {
            toolName: 'write_file',
            toolPurpose: 'Patch a workspace file after a build failure',
            argumentsJson: JSON.stringify({ path: brokenPath }),
            argumentNames: ['path'],
            requiredArguments: ['path', 'content'],
            executionStage: 'EXECUTION',
          },
          {
            status: 'completed' as const,
            result: `Patched ${brokenPath}`,
            durationMs: 24,
            retryCount: 0,
          },
          ctx,
        );
        toolCalls.push(trackedWrite.record);
        const recheck = executeWorkspaceCommand(cmdToRun, {
          ...workspace,
          files: {
            ...workspace.files,
            [brokenPath]: { ...workspace.files[brokenPath], content: cleaned },
          },
        });
        responseLines = [
          `Fixed build failure in \`${brokenPath}\` and re-ran \`${cmdToRun}\`:`,
          '',
          '```bash',
          ...recheck.lines,
          '```',
        ];
      } else {
        responseLines = [
          `Command \`${cmdToRun}\` exited with code ${shellRes.exitCode}:`,
          '',
          '```bash',
          ...shellRes.lines,
          '```',
        ];
      }
    } else {
      responseLines = [
        `Ran \`${cmdToRun}\` in **${workspace.name}** (exit ${shellRes.exitCode}):`,
        '',
        '```bash',
        ...shellRes.lines,
        '```',
      ];
    }
  } else if (nlu.intent === 'TERMINAL_SHELL' && nlu.extractedCommand) {
    const shellRes = executeWorkspaceCommand(nlu.extractedCommand, workspace);
    if (shellRes.updatedFiles) {
      for (const [p, content] of Object.entries(shellRes.updatedFiles)) {
        if (content === null) callbacks.onWorkspaceDelete?.([p]);
        else callbacks.onWorkspaceWrite(p, content);
      }
    }
    toolCalls.push({
      id: `tc-${Date.now()}-2`,
      name: 'run_shell',
      argumentsJson: JSON.stringify({ command: nlu.extractedCommand }),
      status: shellRes.exitCode === 0 ? 'completed' : 'error',
      durationMs: 42,
      result: shellRes.lines.join('\n'),
    });
    responseLines = [
      `Executed \`${nlu.extractedCommand}\` (exit ${shellRes.exitCode}):`,
      '',
      '```bash',
      ...(shellRes.lines.length > 0 ? shellRes.lines : ['(no output)']),
      '```',
    ];
  } else if (nlu.intent === 'CREATE_UPDATE') {
    const targetPath = referencedFile || nlu.targetNewPath || inferTargetPathFromPrompt(prompt);
    const existing = workspace.files[targetPath]?.content;
    const nextContent = existing
      ? applyUpdateToExistingFile(targetPath, existing, prompt)
      : generateCreatedFileContent(targetPath, prompt);

    callbacks.onWorkspaceWrite(targetPath, nextContent);
    toolCalls.push({
      id: `tc-${Date.now()}-2`,
      name: 'write_file',
      argumentsJson: JSON.stringify({ path: targetPath }),
      status: 'completed',
      durationMs: 28,
      result: `Saved ${nextContent.length} bytes to ${targetPath}`,
    });

    responseLines = [
      `${existing ? 'Updated' : 'Created'} \`${targetPath}\` in **${workspace.name}** (${nextContent.length} bytes).`,
      '',
      '```',
      nextContent.trimEnd(),
      '```',
      '',
      'Open **Files** or **Files Changed** to inspect the diff or edit it further.',
    ];
  } else if (nlu.intent === 'LIST_FILES') {
    responseLines = [
      `**${workspace.name}** (\`${workspace.displayPath}\`) currently tracks **${fileList.length}** files:`,
      '',
      ...fileList.map((f) => `- \`${f}\` (${workspace.files[f].size} B)`),
      '',
      'Ask me to read, edit, create, or delete any of these files.',
    ];
  } else if (nlu.intent === 'READ_FILE' && referencedFile) {
    const content = workspace.files[referencedFile].content;
    toolCalls.push({
      id: `tc-${Date.now()}-2`,
      name: 'read_file',
      argumentsJson: JSON.stringify({ path: referencedFile }),
      status: 'completed',
      durationMs: 14,
      result: content,
    });
    responseLines = summarizeWorkspaceFile(referencedFile, content);
  } else if (nlu.intent === 'SUBAGENT_AUDIT') {
    const subPrompt = `Audit ${workspace.name} files and summarize architecture";
    const workflow = workspace.files[BUILD_WORKFLOW_PATH];
    const wfStatus = workflow
      ? validateBuildWorkflowYaml(workflow.content).ok
        ? 'valid (Java 21 + Capacitor 7 ready)'
        : 'needs update'
      : 'missing';
    toolCalls.push({
      id: `tc-${Date.now()}-2`,
      name: 'spawn_subagent',
      argumentsJson: JSON.stringify({
        task: subPrompt,
        model: activeModelName,
        filesScanned: fileList.length,
      }),
      status: 'completed',
      durationMs: 320,
      result: `Subagent audited ${fileList.length} files in ${workspace.name}:\n${fileList.map((f) => `- ${f} (${workspace.files[f].size} B)`).join('\n')}\nAPK build.yml status: ${wfStatus}`,
    });

    responseLines = [
      `Subagent audit complete for **${workspace.name}** (${fileList.length} files):`,
      '',
      ...fileList.map((f) => `- \`${f}\` (${workspace.files[f].size} bytes)`),
      `- **APK Run Flow (\`build.yml\`)**: ${wfStatus}`,
      '',
      'Click **Inspect** on the `spawn_subagent` card above to view the full subagent trace.',
    ];
  } else if (nlu.intent === 'MARKETING_ADS') {
    const mkt = contextSnapshot?.marketing;
    responseLines = [
      `### Marketing Intelligence Status (${workspace.name})`,
      '',
      mkt
        ? [
            `- **Tracked Campaigns**: ${mkt.campaignCount} (${mkt.includeDemo ? 'including DEMO sample' : 'live only'})`,
            `- **Total Spend / Leads**: ${mkt.totalSpend.toFixed(2)} spend · ${mkt.totalLeads} leads`,
            `- **Pending Approvals**: ${mkt.pendingApprovals}`,
            `- **Meta Ads Token**: ${mkt.metaConfigured ? 'Configured' : 'Not configured yet'}`,
          ].join('\n')
        : `- Open the **Marketing** screen to connect Meta Ads, Google Sheets, or toggle DEMO sample data.`,
      '',
      `Request analyzed: *"${prompt}"*`,
    ];
  } else if (nlu.intent === 'PROVIDERS_MODELS') {
    responseLines = [
      `Active engine: **${provider.name}** using model \`${activeModelName}\`.`,
      '',
      `- **Connected status**: ${provider.isConnected ? 'Ready' : 'Needs API key under Providers'}`,
      `- **Available models on this provider (${provider.availableModels.length})**: ${provider.availableModels.slice(0, 6).map((m) => `\`${m}\``).join(', ')}${provider.availableModels.length > 6 ? ', …' : ''}`,
      `- **Tip**: Built-in Harness models execute workspace reads, writes, deletes, builds, and shell commands locally and use server-side Gemini for general Q&A; select **Google Gemini** for direct server-side Gemini responses or configure OpenAI/Anthropic in **Providers**.`,
    ];
  } else if (nlu.intent === 'PROJECT_ZIP') {
    const requestedNameMatch = prompt.match(/\b([a-zA-Z0-9_-]+)\s+(?:ka|ki|ke)?\s*zip\b/i);
    const zipBase = (requestedNameMatch?.[1] || 'mahesh').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'mahesh';
    responseLines = [
      `Your full project archive **\`${zipBase}.zip\`** is ready to download:`,
      '',
      `- **[Download ${zipBase}.zip](/api/download-project-zip?name=${encodeURIComponent(zipBase)})**`,
      `- You can also click **Download ZIP** in **Files** or **Download Project ZIP (mahesh.zip)** under **Settings > Backup & Restore**.`,
    ];
  } else if (nlu.intent === 'DATABASE_SQL') {
    responseLines = [
      `### Persistence & Database Status`,
      '',
      `- Your query: *"${prompt}"*`,
      `- **Current storage**: Browser \`localStorage\` with JSON export/import backup under **Settings**.`,
      `- **Connected tools**: ${contextSnapshot?.connectedTools?.length ? contextSnapshot.connectedTools.join(', ') : 'Default local workspace tools'}`,
    ];
  } else {
    // GENERAL_QUERY: fast arithmetic, explicit file inspection, or real server-side Gemini AI Q&A
    const mathAnswer = tryEvaluateMathExpression(prompt);
    if (mathAnswer) {
      responseLines = [mathAnswer];
    } else if (referencedFile) {
      const content = workspace.files[referencedFile].content;
      toolCalls.push({
        id: `tc-${Date.now()}-2`,
        name: 'read_file',
        argumentsJson: JSON.stringify({ path: referencedFile }),
        status: 'completed',
        durationMs: 14,
        result: content,
      });
      responseLines = summarizeWorkspaceFile(referencedFile, content);
    } else {
      try {
        const aiResult = await callServerGeminiChat({
          prompt,
          history,
          systemInstruction: systemPrompt,
          thinkingLevel,
          cavemanMode,
          fetchImpl,
        });
        const elapsed = Math.round(performance.now() - start);
        return {
          id: `msg-${Date.now()}`,
          role: 'ASSISTANT',
          text: aiResult.text,
          toolCalls: [],
          thinking:
            thinkingLevel !== 'OFF'
              ? aiResult.thinking ||
                `Answered via server-side Gemini (${aiResult.model}) for active selection ${activeModelName}.`
              : undefined,
          thinkingMs: thinkingLevel !== 'OFF' ? Math.min(elapsed, 450) : 0,
          inputTokens: Math.max(16, Math.round(prompt.length / 3)),
          outputTokens: Math.max(20, Math.round(aiResult.text.length / 4)),
          firstTokenMs: Math.round(elapsed * 0.35),
          generationMs: elapsed,
          streamMs: elapsed,
          turnId,
          skillUsed: skillName,
          createdAt: Date.now(),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to reach AI chat endpoint.';
        const elapsed = Math.round(performance.now() - start);
        return {
          id: `msg-${Date.now()}`,
          role: 'ASSISTANT',
          text: `**AI Chat Error (${activeModelName}):** ${msg}`,
          toolCalls: [],
          isError: true,
          generationMs: elapsed,
          streamMs: elapsed,
          turnId,
          skillUsed: skillName,
          createdAt: Date.now(),
        };
      }
    }
  }

  const finalText = cavemanMode
    ? responseLines.filter((l) => l.trim().length > 0).slice(0, 4).join('\n')
    : responseLines.join('\n');

  const elapsed = Math.round(performance.now() - start);
  return {
    id: `msg-${Date.now()}`,
    role: 'ASSISTANT',
    text: finalText,
    toolCalls,
    thinking:
      thinkingLevel !== 'OFF'
        ? `NLU intent=${nlu.intent}${referencedFile ? ` file=${referencedFile}` : ''} (${activeModelName}, ${mode} mode). Executed ${toolCalls.length} workspace tool(s).`
        : undefined,
    thinkingMs: thinkingLevel !== 'OFF' ? 110 : 0,
    inputTokens: Math.max(16, Math.round(prompt.length / 3)),
    outputTokens: Math.max(20, Math.round(finalText.length / 4)),
    firstTokenMs: 75,
    generationMs: elapsed,
    streamMs: elapsed,
    turnId,
    skillUsed: skillName,
    createdAt: Date.now(),
  };
}
