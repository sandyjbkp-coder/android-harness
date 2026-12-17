const EXCLUDED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.playwright-cli',
  '.aistudio',
]);

export function sanitizeZipName(raw?: string): string {
  const withoutExt = (raw || '').trim().replace(/\.zip$/i, '');
  const cleaned = withoutExt.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return cleaned.slice(0, 64) || 'mahesh';
}

export function shouldExcludeFromProjectZip(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return true;

  const segments = normalized.split('/');
  if (segments.some((seg) => EXCLUDED_SEGMENTS.has(seg))) {
    return true;
  }

  const base = segments[segments.length - 1] || '';
  if (base === '.env' || /^\.env\..*local$/i.test(base) || (base.startsWith('.env.') && base !== '.env.example')) {
    return true;
  }

  if (base.toLowerCase().endsWith('.zip')) {
    return true;
  }

  return false;
}

export async function triggerProjectZipDownload(
  name = 'mahesh',
): Promise<{ ok: boolean; filename: string; fileCount?: number; error?: string }> {
  const safeName = sanitizeZipName(name);
  const filename = `${safeName}.zip`;
  try {
    const res = await fetch(`/api/download-project-zip?name=${encodeURIComponent(safeName)}`);
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      return {
        ok: false,
        filename,
        error: errData.error || `Failed to generate ${filename} (HTTP ${res.status})`,
      };
    }

    const fileCountHeader = res.headers.get('X-Project-File-Count');
    const fileCount = fileCountHeader ? Number(fileCountHeader) : undefined;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { ok: true, filename, fileCount: Number.isFinite(fileCount) ? fileCount : undefined };
  } catch (err) {
    return {
      ok: false,
      filename,
      error: err instanceof Error ? err.message : `Failed to download ${filename}`,
    };
  }
}
