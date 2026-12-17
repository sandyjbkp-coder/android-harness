import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { GoogleGenAI } from '@google/genai';
import {
  sanitizeZipName,
  shouldExcludeFromProjectZip,
} from './src/services/projectZipService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DEFAULT_MODEL_ID = 'gemini-4-hydrogen';
const ALLOWED_GEMINI_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.5-flash-lite']);

let cachedClient: { key: string; client: GoogleGenAI } | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  if (cachedClient && cachedClient.key === apiKey) {
    return cachedClient.client;
  }
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  cachedClient = { key: apiKey, client };
  return client;
}

interface HistoryEntry {
  role: 'USER' | 'ASSISTANT';
  text: string;
}

function sanitizeHistory(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: HistoryEntry[] = [];
  for (const item of raw.slice(-12)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { role?: unknown; text?: unknown };
    if ((obj.role === 'USER' || obj.role === 'ASSISTANT') && typeof obj.text === 'string') {
      const text = obj.text.trim();
      if (text) {
        entries.push({ role: obj.role, text: text.slice(0, 4000) });
      }
    }
  }
  return entries;
}

function mapThinkingLevel(raw: unknown): 'low' | 'medium' | undefined {
  if (raw === 'OFF' || raw === 'LOW') return 'low';
  if (raw === 'MEDIUM') return 'medium';
  return undefined;
}

function getHttpStatusFromError(err: unknown): number {
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown; statusCode?: unknown }).status ??
      (err as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status <= 599) {
      return status;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('API_KEY_INVALID') || msg.includes('400')) return 400;
  if (msg.includes('PERMISSION_DENIED') || msg.includes('403')) return 403;
  if (msg.includes('NOT_FOUND') || msg.includes('404')) return 404;
  if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429')) return 429;
  return 502;
}

function formatGeminiErrorMessage(err: unknown, status: number): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (status === 400 || status === 403 || raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED')) {
    return 'Gemini API key is invalid or unauthorized. Please check or select your API key in the Settings > Secrets panel.';
  }
  if (status === 429 || raw.includes('RESOURCE_EXHAUSTED')) {
    return 'Gemini API quota reached (429 RESOURCE_EXHAUSTED). Please try again shortly or check your API key tier in Settings > Secrets.';
  }
  return raw || 'Upstream Gemini request failed.';
}

async function createInteractionWithRetry(
  ai: GoogleGenAI,
  params: {
    model: string;
    prompt: string;
    systemInstruction: string;
    thinkingLevel?: 'low' | 'medium';
  },
) {
  const maxAttempts = 3;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await ai.interactions.create({
        model: params.model,
        input: params.prompt,
        system_instruction: params.systemInstruction,
        ...(params.thinkingLevel
          ? { generation_config: { thinking_level: params.thinkingLevel } }
          : {}),
        store: false,
      });
    } catch (err) {
      lastError = err;
      const status = getHttpStatusFromError(err);
      const isTransient = status >= 500 || status === 429;
      if (!isTransient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
    }
  }

  throw lastError;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.post('/api/chat', async (req, res) => {
    const body = req.body as {
      prompt?: unknown;
      history?: unknown;
      systemInstruction?: unknown;
      thinkingLevel?: unknown;
      cavemanMode?: unknown;
      model?: unknown;
      stream?: unknown;
    } | null;

    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required.' });
      return;
    }
    if (prompt.length > 32000) {
      res.status(400).json({ error: 'Prompt exceeds maximum allowed length (32,000 chars).' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'Gemini API key is not configured yet. Please check or select your API key in the AI Studio Settings > Secrets panel.',
        code: 'MISSING_API_KEY',
      });
      return;
    }

    const requestedModel = typeof body?.model === 'string' ? body.model.trim() : '';
    const modelId = ALLOWED_GEMINI_MODELS.has(requestedModel) ? requestedModel : DEFAULT_MODEL_ID;

    const history = sanitizeHistory(body?.history);
    const priorHistory =
      history.length > 0 && history[history.length - 1]?.role === 'USER' && history[history.length - 1]?.text === prompt
        ? history.slice(0, -1)
        : history;

    const baseInstruction =
      typeof body?.systemInstruction === 'string' && body.systemInstruction.trim()
        ? body.systemInstruction.trim().slice(0, 4000)
        : 'You are a helpful coding and general knowledge assistant.';

    const instructionParts = [
      baseInstruction,
      'Answer the user question directly, accurately, and clearly.',
      'Match the user language naturally (if the user writes in Hinglish or Hindi, respond in clear, natural Hinglish/Hindi; if in English, respond in English).',
      body?.cavemanMode === true ? 'Keep your answer ultra-concise.' : '',
    ].filter(Boolean);

    if (priorHistory.length > 0) {
      const formattedHistory = priorHistory
        .slice(-8)
        .map((m) => `${m.role === 'USER' ? 'User' : 'Assistant'}: ${m.text}`)
        .join('\n');
      instructionParts.push(`Recent conversation context:\n${formattedHistory}`);
    }

    const thinkingLevel = mapThinkingLevel(body?.thinkingLevel);
    const systemInstruction = instructionParts.join('\n\n');

    if (body?.stream === true) {
      try {
        const stream = await ai.interactions.create({
          model: modelId,
          input: prompt,
          system_instruction: systemInstruction,
          ...(thinkingLevel ? { generation_config: { thinking_level: thinkingLevel } } : {}),
          stream: true,
          store: false,
        });
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        for await (const event of stream) {
          if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
            res.write(`data: ${JSON.stringify({ delta: event.delta.text })}\n\n`);
          }
        }
        res.write(`data: ${JSON.stringify({ done: true, model: modelId })}\n\n`);
        res.end();
      } catch (err) {
        const status = getHttpStatusFromError(err);
        const message = formatGeminiErrorMessage(err, status);
        if (!res.headersSent) {
          res.status(status).json({ error: message });
        } else {
          res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
          res.end();
        }
      }
      return;
    }

    try {
      const interaction = await createInteractionWithRetry(ai, {
        model: modelId,
        prompt,
        systemInstruction,
        thinkingLevel,
      });

      const text = interaction.output_text?.trim();
      if (!text) {
        res.status(502).json({ error: 'Model returned an empty response.' });
        return;
      }

      const thoughtSummary = (interaction.steps ?? [])
        .filter((step) => step.type === 'thought')
        .map((step) =>
          Array.isArray(step.summary)
            ? step.summary
                .filter((c): c is { type: 'text'; text: string } => c.type === 'text' && 'text' in c && typeof c.text === 'string')
                .map((c) => c.text)
                .join('')
            : '',
        )
        .filter(Boolean)
        .join('\n\n');

      res.json({
        text,
        thinking: thoughtSummary || undefined,
        model: modelId,
      });
    } catch (err) {
      const status = getHttpStatusFromError(err);
      const message = formatGeminiErrorMessage(err, status);
      res.status(status).json({ error: message });
    }
  });

  app.get('/api/download-project-zip', async (req, res) => {
    const rawName = typeof req.query.name === 'string' ? req.query.name : 'mahesh';
    const archiveName = sanitizeZipName(rawName);
    const filename = `${archiveName}.zip`;

    try {
      const zip = new JSZip();
      const rootFolder = zip.folder(archiveName);
      if (!rootFolder) {
        throw new Error('Unable to initialize ZIP root folder.');
      }

      let fileCount = 0;

      const walkDir = async (dirPath: string) => {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dirPath, entry.name);
          const relPosix = path.relative(__dirname, fullPath).split(path.sep).join('/');
          if (shouldExcludeFromProjectZip(relPosix)) {
            continue;
          }
          if (entry.isDirectory()) {
            await walkDir(fullPath);
          } else if (entry.isFile()) {
            const data = await fs.readFile(fullPath);
            rootFolder.file(relPosix, data);
            fileCount += 1;
          }
        }
      };

      await walkDir(__dirname);

      const zipBuffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Project-File-Count', String(fileCount));
      res.setHeader('Cache-Control', 'no-store');
      res.send(zipBuffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to build project ZIP archive.';
      res.status(500).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AndroidHarness server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
