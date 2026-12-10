import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { askClaudeCode, detectClaudeCode } from './claude-code.js';

export type LocalCliTool = 'claude' | 'agy' | 'codex' | 'gemini';

export interface LocalCliStatus {
  tool: LocalCliTool;
  provider: 'anthropic' | 'antigravity' | 'openai' | 'gemini';
  label: string;
  installed: boolean;
  path?: string;
  version?: string;
}

const TOOL_META: Record<LocalCliTool, { provider: LocalCliStatus['provider']; label: string; bins: string[]; winBins: string[] }> = {
  claude: { provider: 'anthropic', label: 'Claude Code CLI', bins: ['claude'], winBins: ['claude.exe', 'claude.cmd'] },
  agy: { provider: 'antigravity', label: 'Antigravity CLI (agy)', bins: ['agy'], winBins: ['agy.exe', 'agy.cmd'] },
  codex: { provider: 'openai', label: 'OpenAI Codex CLI', bins: ['codex'], winBins: ['codex.exe', 'codex.cmd'] },
  gemini: { provider: 'gemini', label: 'Google Gemini CLI', bins: ['gemini'], winBins: ['gemini.exe', 'gemini.cmd'] },
};

function candidatePaths(tool: LocalCliTool): string[] {
  const home = homedir();
  const extra =
    process.platform === 'win32'
      ? [
          join(process.env.APPDATA ?? '', 'npm'),
          join(home, '.local', 'bin'),
          join(process.env.LOCALAPPDATA ?? '', 'Programs', tool),
        ]
      : [
          join(home, '.local', 'bin'),
          join(home, '.claude', 'local'),
          join(home, '.gemini', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
        ];
  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...extra].filter(Boolean);
  const names = process.platform === 'win32' ? TOOL_META[tool].winBins : TOOL_META[tool].bins;
  return [...new Set(dirs.flatMap((d) => names.map((n) => join(d, n))))].filter((p) => existsSync(p));
}

function runBin(file: string, args: string[], timeout: number, input?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const isCmd = file.toLowerCase().endsWith('.cmd');
    const child = isCmd
      ? spawn('cmd.exe', ['/d', '/s', '/c', `"${file}"`, ...args], { windowsHide: true })
      : spawn(file, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export async function detectCli(tool: LocalCliTool): Promise<LocalCliStatus> {
  const meta = TOOL_META[tool];
  if (tool === 'claude') {
    const c = await detectClaudeCode();
    return { tool, provider: meta.provider, label: meta.label, installed: c.installed, path: c.installed ? c.path : undefined, version: c.installed ? c.version : undefined };
  }
  for (const bin of candidatePaths(tool)) {
    const r = await runBin(bin, ['--version'], 8_000);
    if (r.code === 0) {
      const line = (r.stdout || r.stderr).trim().split(/\r?\n/)[0] ?? 'installed';
      return { tool, provider: meta.provider, label: meta.label, installed: true, path: bin, version: line.slice(0, 60) };
    }
  }
  return { tool, provider: meta.provider, label: meta.label, installed: false };
}

export async function detectAllClis(): Promise<LocalCliStatus[]> {
  return Promise.all((['claude', 'agy', 'codex', 'gemini'] as const).map((t) => detectCli(t)));
}

/**
 * Tests a local CLI using the member's own authenticated session.
 * Never touches, reads, or copies third-party credential files.
 */
export async function testLocalCli(tool: LocalCliTool, prompt: string) {
  const det = await detectCli(tool);
  if (!det.installed || !det.path) {
    return { ok: false as const, authenticated: false, version: '', error: `${det.label} tidak ditemukan di komputer ini.` };
  }
  if (tool === 'claude') {
    const r = await askClaudeCode(det.path, prompt);
    return { ...r, version: det.version ?? '' };
  }

  const clean = prompt.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 1000);
  const started = Date.now();
  const argSets: string[][] =
    tool === 'codex'
      ? [['exec', clean]]
      : tool === 'agy'
        ? [['-p', clean], ['--prompt', clean]]
        : [['-p', clean]];

  let lastResult = { code: -1 as number | null, stdout: '', stderr: '' };
  for (const args of argSets) {
    const r = await runBin(det.path, args, 45_000);
    lastResult = r;
    if (r.code === 0 && (r.stdout.trim() || r.stderr.trim())) {
      return {
        ok: true as const,
        authenticated: true,
        version: det.version ?? '',
        answer: (r.stdout.trim() || r.stderr.trim()).slice(0, 800),
        latencyMs: Date.now() - started,
      };
    }
    const isUnknownFlag = /unknown option|unrecognized option|unexpected argument/i.test(`${r.stderr}\n${r.stdout}`);
    if (!isUnknownFlag) break;
  }
  const combined = `${lastResult.stderr}\n${lastResult.stdout}`.trim();
  const notLoggedIn = /login|auth|credential|api key|sign in|unauthorized/i.test(combined);
  return {
    ok: false as const,
    authenticated: !notLoggedIn ? null : false,
    version: det.version ?? '',
    error: combined.slice(0, 400) || `${tool} exited with code ${lastResult.code}`,
  };
}

/** Probes a member's local 9Router proxy (default http://localhost:20128/v1) from the Desktop app. */
export async function probeLocal9Router(baseUrl = 'http://localhost:20128/v1', apiKey?: string) {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  const endpoint = clean.endsWith('/v1') ? `${clean}/models` : `${clean}/v1/models`;
  try {
    const headers: Record<string, string> = {};
    if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim().replace(/^Bearer\s+/i, '')}`;
    const res = await fetch(endpoint, { headers, signal: AbortSignal.timeout(6_000) });
    if (!res.ok) {
      return { reachable: false as const, baseUrl: clean, models: [] as string[], error: `HTTP ${res.status}` };
    }
    const body = (await res.json().catch(() => ({}))) as { data?: { id?: string }[] };
    const models = (body.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id)).slice(0, 300);
    return { reachable: true as const, baseUrl: clean, models, error: null };
  } catch (e) {
    return { reachable: false as const, baseUrl: clean, models: [] as string[], error: (e as Error).message };
  }
}
