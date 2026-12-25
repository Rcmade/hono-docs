// src/cli/notifier.ts
// Lightweight, CI-safe remote CLI notice & update notifier for @rcmade/hono-docs.
// - Fetches notices and optional latestVersion from console.rcmade.io (anonymous).
// - Zero hardcoded tip fallback: if the API fails or disables notices, nothing is shown.
// - Defends against terminal escape injection via strict color allowlisting,
//   control-character stripping, part/length bounds, and URL protocol validation.
// - Caches API responses for server-provided ttlSeconds (default 24h, clamped 5m–30d).
// - Never runs in CI or non-interactive terminals; respects NO_COLOR,
//   NO_UPDATE_NOTIFIER, and HONO_DOCS_NO_TIPS.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getLibDir } from "../utils/libDir";

const PKG_NAME = "@rcmade/hono-docs";
const PRODUCT_ID = "hono-docs";
const DEFAULT_NOTICE_API_URL = "https://console.rcmade.io/api/app/notice";
const NPM_REGISTRY_URL = `https://registry.npmjs.org/${encodeURIComponent(PKG_NAME)}/latest`;

const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const ERROR_BACKOFF_MS = 60 * 60 * 1000; // 1 hour
const MIN_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TIP_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12 hours
const FETCH_TIMEOUT_MS = 5000;

export const MAX_NOTICE_PARTS = 20;
export const MAX_NOTICE_CHARS = 350;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const ANSI_CSI_OSC_RE =
  // Strip OSC (ESC ] ... BEL/ST) and CSI (ESC [ ... final byte) sequences
  // before removing remaining C0/C1 control characters.
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/g;

export type ColorToken =
  | "cyan"
  | "yellow"
  | "green"
  | "red"
  | "blue"
  | "magenta"
  | "gray"
  | "white";

export interface NoticePart {
  text: string;
  color?: ColorToken;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface SanitizedNotice {
  enabled: boolean;
  id?: string;
  parts: NoticePart[];
  url?: string;
}

interface CliMeta {
  nextFetchAt?: number;
  lastUpdateCheck?: number;
  latestVersion?: string;
  versionFromApi?: boolean;
  lastTipShown?: number;
  cachedNotice?: SanitizedNotice;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  white: "\x1b[97m",
  gray: "\x1b[90m",
  cyan: "\x1b[96m",
  green: "\x1b[92m",
  yellow: "\x1b[93m",
  blue: "\x1b[94m",
  magenta: "\x1b[95m",
  red: "\x1b[91m",
} as const;

const COLOR_MAP: Record<ColorToken, string> = {
  cyan: ANSI.cyan,
  yellow: ANSI.yellow,
  green: ANSI.green,
  red: ANSI.red,
  blue: ANSI.blue,
  magenta: ANSI.magenta,
  gray: ANSI.gray,
  white: ANSI.white,
};

function isColorToken(value: unknown): value is ColorToken {
  return typeof value === "string" && value in COLOR_MAP;
}

function useColors(): boolean {
  return !process.env.NO_COLOR;
}

function style(ansi: string, text: string): string {
  if (!ansi || !useColors()) return text;
  return `${ansi}${text}${ANSI.reset}`;
}

/** Strips ANSI CSI/OSC sequences and C0/C1 control characters to prevent terminal escape injection. */
export function sanitizeText(input: string): string {
  return input.replace(ANSI_CSI_OSC_RE, "").replace(CONTROL_CHARS_RE, "");
}

function sanitizeSemver(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeText(raw).trim();
  return SEMVER_RE.test(cleaned) ? cleaned : undefined;
}

/** Validates and normalizes an http/https URL, or returns undefined. */
export function sanitizeUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeText(raw).trim();
  if (!cleaned) return undefined;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Clamps server-provided TTL (seconds) to safe bounds in milliseconds. */
export function clampTtlMs(ttlSeconds: unknown): number {
  if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds)) {
    return DEFAULT_CACHE_TTL_MS;
  }
  const ms = Math.floor(ttlSeconds * 1000);
  if (ms < MIN_CACHE_TTL_MS) return MIN_CACHE_TTL_MS;
  if (ms > MAX_CACHE_TTL_MS) return MAX_CACHE_TTL_MS;
  return ms;
}

/** Validates and sanitizes an untrusted notice payload from the remote API. */
export function validateNoticePayload(raw: unknown): {
  notice: SanitizedNotice;
  ttlMs: number;
  latestVersion?: string;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") {
    return null;
  }

  const ttlMs = clampTtlMs(obj.ttlSeconds);
  const latestVersion = sanitizeSemver(obj.latestVersion);

  if (!obj.enabled) {
    return {
      notice: { enabled: false, parts: [] },
      ttlMs,
      latestVersion,
    };
  }

  const rawParts = Array.isArray(obj.parts) ? obj.parts : [];
  const sanitizedParts: NoticePart[] = [];
  let totalChars = 0;

  for (const item of rawParts) {
    if (sanitizedParts.length >= MAX_NOTICE_PARTS) break;
    if (totalChars >= MAX_NOTICE_CHARS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;

    const partObj = item as Record<string, unknown>;
    if (typeof partObj.text !== "string") continue;

    let text = sanitizeText(partObj.text);
    if (!text) continue;

    const remaining = MAX_NOTICE_CHARS - totalChars;
    if (text.length > remaining) {
      text = text.slice(0, remaining);
    }

    const color = isColorToken(partObj.color) ? partObj.color : undefined;
    const bold = partObj.bold === true ? true : undefined;
    const dim = partObj.dim === true ? true : undefined;
    const italic = partObj.italic === true ? true : undefined;
    const underline = partObj.underline === true ? true : undefined;

    sanitizedParts.push({
      text,
      ...(color ? { color } : {}),
      ...(bold ? { bold } : {}),
      ...(dim ? { dim } : {}),
      ...(italic ? { italic } : {}),
      ...(underline ? { underline } : {}),
    });
    totalChars += text.length;
  }

  const id =
    typeof obj.id === "string"
      ? sanitizeText(obj.id).trim().slice(0, 64) || undefined
      : undefined;
  const url = sanitizeUrl(obj.url);

  return {
    notice: {
      enabled: sanitizedParts.length > 0,
      ...(id ? { id } : {}),
      parts: sanitizedParts,
      ...(url ? { url } : {}),
    },
    ttlMs,
    latestVersion,
  };
}

/** Renders sanitized notice parts using the strict local ANSI style allowlist. */
export function renderNoticeParts(parts: NoticePart[]): string {
  return parts
    .map((part) => {
      const safeText = sanitizeText(part.text);
      const modifiers =
        (part.bold ? ANSI.bold : "") +
        (part.dim ? ANSI.dim : "") +
        (part.italic ? ANSI.italic : "") +
        (part.underline ? ANSI.underline : "");
      const colorAnsi =
        part.color && isColorToken(part.color) ? COLOR_MAP[part.color] : "";
      return style(`${modifiers}${colorAnsi}`, safeText);
    })
    .join("");
}

function isCI(): boolean {
  const env = process.env;
  return Boolean(
    env.CI ||
    env.CONTINUOUS_INTEGRATION ||
    env.GITHUB_ACTIONS ||
    env.GITLAB_CI ||
    env.CIRCLECI ||
    env.TRAVIS ||
    env.BUILDKITE ||
    env.VERCEL ||
    env.NETLIFY,
  );
}

function isDisabled(envKey: string): boolean {
  const val = process.env[envKey];
  return val === "1" || val === "true";
}

function getCacheFilePath(): string {
  const base =
    process.env.XDG_CACHE_HOME ||
    (process.platform === "win32" && process.env.LOCALAPPDATA) ||
    path.join(os.homedir(), ".cache");
  return path.join(base, "hono-docs", "cli-meta.json");
}

function readMeta(): CliMeta {
  try {
    const raw = fs.readFileSync(getCacheFilePath(), "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as CliMeta)
      : {};
  } catch {
    return {};
  }
}

function writeMeta(meta: CliMeta): void {
  const file = getCacheFilePath();
  const tmpFile = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmpFile, JSON.stringify(meta, null, 2), "utf-8");
    fs.renameSync(tmpFile, file);
  } catch {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function getCurrentVersion(): string {
  try {
    const pkgPath = path.join(getLibDir(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
      version?: string;
    };
    return typeof pkg.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

/** Returns true if `latest` is strictly newer than `current` (semver x.y.z). */
export function isNewerVersion(current: string, latest: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/, "")
      .split("-")[0]
      .split(".")
      .map((n) => parseInt(n, 10) || 0);

  const [ca = 0, cb = 0, cc = 0] = parse(current);
  const [la = 0, lb = 0, lc = 0] = parse(latest);

  if (la !== ca) return la > ca;
  if (lb !== cb) return lb > cb;
  return lc > cc;
}

function resolveNoticeApiUrl(currentVersion: string): string | undefined {
  const override = process.env.HONO_DOCS_NOTICE_API_URL;
  const baseUrl = sanitizeUrl(override || DEFAULT_NOTICE_API_URL);
  if (!baseUrl) return undefined;

  const url = new URL(baseUrl);
  url.searchParams.set("product", PRODUCT_ID);
  url.searchParams.set("v", currentVersion);
  return url.toString();
}

async function fetchJson(
  url: string,
): Promise<{ status: number; data: unknown } | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (res.status === 204) return { status: 204, data: null };
    if (!res.ok) return null;
    return { status: res.status, data: await res.json() };
  } catch {
    return null;
  }
}

async function fetchRemoteNotice(currentVersion: string): Promise<{
  notice: SanitizedNotice;
  ttlMs: number;
  latestVersion?: string;
} | null> {
  const endpoint = resolveNoticeApiUrl(currentVersion);
  if (!endpoint) return null;

  const res = await fetchJson(endpoint);
  if (!res) return null;

  if (res.status === 204) {
    return {
      notice: { enabled: false, parts: [] },
      ttlMs: DEFAULT_CACHE_TTL_MS,
    };
  }

  return validateNoticePayload(res.data);
}

async function fetchLatestVersionFromNpm(): Promise<string | undefined> {
  const res = await fetchJson(NPM_REGISTRY_URL);
  if (!res || !res.data || typeof res.data !== "object") return undefined;
  return sanitizeSemver((res.data as { version?: unknown }).version);
}

/**
 * Checks the cached `console.rcmade.io` notice API (and falls back to npm for
 * version checks only if omitted by the API). Shows at most one message at
 * the end of an interactive CLI run:
 * - If a newer version is available, prints the update banner.
 * - Otherwise, if an enabled remote notice is cached and 12 hours have elapsed
 *   since the last tip, renders the sanitized colored notice.
 * - If the API is unreachable or disabled, prints nothing.
 */
export async function checkAndNotify(): Promise<void> {
  try {
    if (!process.stdout.isTTY || isCI()) return;

    const updatesDisabled = isDisabled("NO_UPDATE_NOTIFIER");
    const tipsDisabled = isDisabled("HONO_DOCS_NO_TIPS");
    if (updatesDisabled && tipsDisabled) return;

    const currentVersion = getCurrentVersion();
    if (!currentVersion) return;

    const now = Date.now();
    const meta = readMeta();
    let metaDirty = false;
    let showedNotice = false;
    let apiProvidedVersion = false;

    // 1. Fetch remote notice API when cache expires
    const shouldFetchApi = !meta.nextFetchAt || now >= meta.nextFetchAt;
    if (shouldFetchApi) {
      const result = await fetchRemoteNotice(currentVersion);
      if (result) {
        meta.cachedNotice = result.notice;
        meta.nextFetchAt = now + result.ttlMs;
        if (result.latestVersion) {
          meta.latestVersion = result.latestVersion;
          meta.lastUpdateCheck = now;
          meta.versionFromApi = true;
          apiProvidedVersion = true;
        } else {
          meta.versionFromApi = false;
        }
      } else {
        // Fail closed: back off for 1h and clear stale notice (zero hardcoded fallback)
        meta.nextFetchAt = now + ERROR_BACKOFF_MS;
        meta.versionFromApi = false;
        delete meta.cachedNotice;
      }
      metaDirty = true;
    }

    // 2. Update check (npm fallback when the remote API does not provide latestVersion)
    if (!updatesDisabled) {
      const shouldFallbackNpm =
        !apiProvidedVersion &&
        !meta.versionFromApi &&
        (!meta.lastUpdateCheck ||
          now - meta.lastUpdateCheck >= DEFAULT_CACHE_TTL_MS);

      if (shouldFallbackNpm) {
        const npmVersion = await fetchLatestVersionFromNpm();
        meta.lastUpdateCheck = now;
        if (npmVersion) {
          meta.latestVersion = npmVersion;
        }
        metaDirty = true;
      }

      if (
        meta.latestVersion &&
        isNewerVersion(currentVersion, meta.latestVersion)
      ) {
        process.stdout.write(
          `  ${style(ANSI.yellow, "↑")}  ${style(ANSI.dim, "Update available:")} ` +
            `${style(ANSI.dim, `v${currentVersion}`)} → ` +
            `${style(`${ANSI.bold}${ANSI.cyan}`, `v${meta.latestVersion}`)}  ` +
            `${style(ANSI.dim, `·  npm i -D ${PKG_NAME}@latest`)}\n\n`,
        );
        showedNotice = true;
      }
    }

    // 3. Remote notice (at most once every 12 hours, never stacked with update banner)
    if (
      !showedNotice &&
      !tipsDisabled &&
      meta.cachedNotice?.enabled &&
      Array.isArray(meta.cachedNotice.parts) &&
      meta.cachedNotice.parts.length > 0
    ) {
      const shouldShowTip =
        !meta.lastTipShown || now - meta.lastTipShown >= TIP_INTERVAL_MS;

      if (shouldShowTip) {
        const body = renderNoticeParts(meta.cachedNotice.parts);
        const safeUrl = sanitizeUrl(meta.cachedNotice.url);
        const suffix = safeUrl ? ` ${style(ANSI.dim, `→ ${safeUrl}`)}` : "";
        process.stdout.write(`  ${body}${suffix}\n\n`);
        meta.lastTipShown = now;
        metaDirty = true;
      }
    }

    if (metaDirty) {
      writeMeta(meta);
    }
  } catch {
    // Never fail the CLI due to the notifier
  }
}
