import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  MAX_NOTICE_CHARS,
  MAX_NOTICE_PARTS,
  checkAndNotify,
  clampTtlMs,
  isNewerVersion,
  renderNoticeParts,
  sanitizeText,
  sanitizeUrl,
  validateNoticePayload,
} from "../src/cli/notifier";

async function main(): Promise<void> {
  // ── 1. Sanitization & security checks ───────────────────────────────────────
  assert.equal(MAX_NOTICE_PARTS, 20);
  assert.equal(MAX_NOTICE_CHARS, 350);
  assert.equal(sanitizeText("hi\x1b[31mred\x07\nworld"), "hiredworld");
  assert.equal(sanitizeText("a\x1b]0;evil\x07b"), "ab");
  assert.equal(sanitizeText("a\x1b]0;evil\x1b\\b"), "ab");
  assert.equal(sanitizeText("clean text \t\r\n"), "clean text ");
  assert.equal(sanitizeText("\u009B31mred"), "31mred");

  assert.equal(sanitizeUrl("javascript:alert(1)"), undefined);
  assert.equal(sanitizeUrl("data:text/html,<script>alert(1)</script>"), undefined);
  assert.equal(sanitizeUrl("file:///etc/passwd"), undefined);
  assert.equal(sanitizeUrl("not a url"), undefined);
  assert.equal(sanitizeUrl(""), undefined);
  assert.equal(sanitizeUrl(null), undefined);
  assert.equal(
    sanitizeUrl("https://secrets.rcmade.io/?a=1\x1b[31m"),
    "https://secrets.rcmade.io/?a=1",
  );
  assert.equal(
    sanitizeUrl("http://localhost:5001/api/app/notice"),
    "http://localhost:5001/api/app/notice",
  );

  // ── 2. TTL clamping ─────────────────────────────────────────────────────────
  assert.equal(clampTtlMs(-100), 5 * 60 * 1000);
  assert.equal(clampTtlMs(0), 5 * 60 * 1000);
  assert.equal(clampTtlMs(10), 5 * 60 * 1000);
  assert.equal(clampTtlMs(3600), 3600 * 1000);
  assert.equal(clampTtlMs(999999999), 30 * 24 * 60 * 60 * 1000);
  assert.equal(clampTtlMs(NaN), 24 * 60 * 60 * 1000);
  assert.equal(clampTtlMs(Infinity), 24 * 60 * 60 * 1000);
  assert.equal(clampTtlMs("3600"), 24 * 60 * 60 * 1000);
  assert.equal(clampTtlMs(undefined), 24 * 60 * 60 * 1000);

  // ── 3. Semver comparison ────────────────────────────────────────────────────
  assert.equal(isNewerVersion("1.4.3", "2.0.0"), true);
  assert.equal(isNewerVersion("1.4.3", "1.5.0"), true);
  assert.equal(isNewerVersion("1.4.3", "1.4.4"), true);
  assert.equal(isNewerVersion("v1.4.3", "v1.4.4"), true);
  assert.equal(isNewerVersion("1.4.3", "1.4.3"), false);
  assert.equal(isNewerVersion("1.5.0", "1.4.3"), false);
  assert.equal(isNewerVersion("2.0.0", "1.9.9"), false);
  assert.equal(isNewerVersion("1.4.3-beta.1", "1.4.3"), false);

  // ── 4. Payload validation & bounds (20 parts, 350 chars) ────────────────────
  const manyParts = Array.from({ length: 30 }, (_, i) => ({
    text: "A".repeat(30) + i,
    color: i === 0 ? "cyan" : i === 2 ? "default" : "rainbow",
    bold: i === 0 ? true : "yes",
    dim: i === 1,
    italic: i === 0,
    underline: i === 0,
  }));
  const validated = validateNoticePayload({
    enabled: true,
    id: "  test-1\x1b[31m  ",
    parts: manyParts,
    url: "https://secrets.rcmade.io",
    ttlSeconds: 3600,
    latestVersion: "1.4.3",
  });
  assert.ok(validated);
  assert.ok(validated.notice.parts.length <= MAX_NOTICE_PARTS);
  assert.equal(
    validated.notice.parts.reduce((sum, p) => sum + p.text.length, 0),
    MAX_NOTICE_CHARS,
  );
  assert.equal(validated.notice.id, "test-1");
  assert.equal(validated.notice.parts[0].color, "cyan");
  assert.equal(validated.notice.parts[0].bold, true);
  assert.equal(validated.notice.parts[0].italic, true);
  assert.equal(validated.notice.parts[0].underline, true);
  assert.equal(validated.notice.parts[1].color, undefined);
  assert.equal(validated.notice.parts[1].dim, true);
  assert.equal(validated.notice.parts[1].bold, undefined);

  assert.equal(validateNoticePayload(null), null);
  assert.equal(validateNoticePayload([]), null);
  assert.equal(validateNoticePayload({}), null);
  assert.equal(validateNoticePayload({ enabled: "true" }), null);

  const emptyEnabled = validateNoticePayload({
    enabled: true,
    id: "empty",
    parts: [{ text: "\x1b[31m\x07" }, { text: "" }],
    ttlSeconds: 600,
  });
  assert.ok(emptyEnabled);
  assert.equal(emptyEnabled.notice.enabled, false);
  assert.equal(emptyEnabled.notice.parts.length, 0);

  const disabled = validateNoticePayload({
    enabled: false,
    ttlSeconds: 600,
    latestVersion: "not-semver",
  });
  assert.ok(disabled);
  assert.equal(disabled.notice.enabled, false);
  assert.equal(disabled.latestVersion, undefined);

  // ── 5. Rendering & NO_COLOR spec ────────────────────────────────────────────
  const allStyledPart = {
    text: "Ray\x1b[31m",
    color: "cyan" as const,
    bold: true,
    dim: true,
    italic: true,
    underline: true,
  };
  process.env.NO_COLOR = "1";
  assert.equal(renderNoticeParts([allStyledPart]), "Ray");
  process.env.NO_COLOR = "";
  const styled = renderNoticeParts([allStyledPart]);
  assert.ok(styled.includes("\x1b[1m"));
  assert.ok(styled.includes("\x1b[2m"));
  assert.ok(styled.includes("\x1b[3m"));
  assert.ok(styled.includes("\x1b[4m"));
  assert.ok(styled.includes("\x1b[96m"));
  assert.ok(!styled.includes("\x1b[31m")); // injected ANSI stripped
  delete process.env.NO_COLOR;

  // All 8 allowlisted colors emit distinct codes
  const colors = [
    "cyan",
    "yellow",
    "green",
    "red",
    "blue",
    "magenta",
    "gray",
    "white",
  ] as const;
  const renderedColors = new Set(
    colors.map((color) => renderNoticeParts([{ text: "x", color }])),
  );
  assert.equal(renderedColors.size, colors.length);

  // ── 6. Integration tests against real local HTTP server ─────────────────────
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), "hono-docs-test-"));
  const origXdg = process.env.XDG_CACHE_HOME;
  const origUrl = process.env.HONO_DOCS_NOTICE_API_URL;
  const origIsTTY = process.stdout.isTTY;
  const origWrite = process.stdout.write.bind(process.stdout);

  let requests = 0;
  let lastReqUrl = "";
  let serverPayload: Record<string, unknown> = {
    enabled: true,
    id: "ray-secrets-q4",
    parts: [
      { text: "Sync " },
      { text: ".env secrets", color: "yellow", bold: true },
      { text: " with " },
      { text: "Ray Secrets", color: "cyan", bold: true },
    ],
    url: "https://secrets.rcmade.io/?utm_source=hono-docs&utm_medium=cli",
    ttlSeconds: 3600,
    latestVersion: "1.4.3",
  };
  let serverStatus = 200;

  const server = http.createServer((req, res) => {
    requests++;
    lastReqUrl = req.url ?? "";
    res.statusCode = serverStatus;
    if (serverStatus === 204) {
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(serverPayload));
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  process.env.XDG_CACHE_HOME = tmpCache;
  process.env.HONO_DOCS_NOTICE_API_URL = `http://127.0.0.1:${addr.port}/api/app/notice`;
  Object.defineProperty(process.stdout, "isTTY", {
    value: true,
    configurable: true,
  });
  delete process.env.CI;
  delete process.env.GITHUB_ACTIONS;
  delete process.env.NO_UPDATE_NOTIFIER;
  delete process.env.HONO_DOCS_NO_TIPS;

  let captured = "";
  process.stdout.write = ((chunk: unknown) => {
    captured += String(chunk);
    return true;
  }) as typeof process.stdout.write;

  const metaPath = path.join(tmpCache, "hono-docs", "cli-meta.json");
  const clearCache = () => fs.rmSync(tmpCache, { recursive: true, force: true });

  try {
    // (a) First call fetches API and renders colored notice
    await checkAndNotify();
    assert.equal(requests, 1);
    assert.ok(lastReqUrl.startsWith("/api/app/notice?product=hono-docs&v="));
    assert.ok(captured.includes("Ray Secrets"));
    assert.ok(
      captured.includes(
        "https://secrets.rcmade.io/?utm_source=hono-docs&utm_medium=cli",
      ),
    );

    // (b) Second call uses cache — zero extra HTTP requests, no repeat tip
    captured = "";
    await checkAndNotify();
    assert.equal(requests, 1);
    assert.equal(captured, "");

    // (c) Corrupted cache (parts: null) does NOT crash
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        nextFetchAt: Date.now() + 60_000,
        lastUpdateCheck: Date.now(),
        versionFromApi: true,
        cachedNotice: { enabled: true, parts: null },
      }),
    );
    captured = "";
    await checkAndNotify();
    assert.equal(requests, 1);
    assert.equal(captured, "");

    // (d) Invalid JSON cache recovers cleanly and fetches again
    fs.writeFileSync(metaPath, "{broken-json");
    captured = "";
    await checkAndNotify();
    assert.equal(requests, 2);
    assert.ok(captured.includes("Ray Secrets"));

    // (e) Update banner suppresses tip (never stacked)
    clearCache();
    serverPayload = { ...serverPayload, latestVersion: "9.9.9" };
    captured = "";
    await checkAndNotify();
    assert.equal(requests, 3);
    assert.ok(captured.includes("Update available"));
    assert.ok(!captured.includes("Ray Secrets"));

    // (f) enabled: false prints nothing
    clearCache();
    serverPayload = { enabled: false, ttlSeconds: 600, latestVersion: "1.4.3" };
    captured = "";
    await checkAndNotify();
    assert.equal(requests, 4);
    assert.equal(captured, "");

    // (g) HTTP 204 prints nothing
    clearCache();
    serverStatus = 204;
    captured = "";
    await checkAndNotify();
    assert.equal(requests, 5);
    assert.equal(captured, "");

    // (h) HTTP 500 fails closed (zero hardcoded fallback) & backs off ~1h
    clearCache();
    serverStatus = 500;
    captured = "";
    const before = Date.now();
    await checkAndNotify();
    assert.equal(requests, 6);
    assert.equal(captured, "");
    const saved = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as {
      nextFetchAt: number;
      cachedNotice?: unknown;
    };
    assert.equal(saved.cachedNotice, undefined);
    const backoffMs = saved.nextFetchAt - before;
    assert.ok(backoffMs >= 59 * 60 * 1000 && backoffMs <= 61 * 60 * 1000);

    // (i) CI & opt-out env vars skip network and output completely
    clearCache();
    serverStatus = 200;
    serverPayload = {
      enabled: true,
      id: "x",
      parts: [{ text: "hello" }],
      ttlSeconds: 600,
    };
    process.env.CI = "true";
    await checkAndNotify();
    assert.equal(requests, 6);
    delete process.env.CI;

    process.env.NO_UPDATE_NOTIFIER = "1";
    process.env.HONO_DOCS_NO_TIPS = "1";
    await checkAndNotify();
    assert.equal(requests, 6);
    delete process.env.NO_UPDATE_NOTIFIER;
    delete process.env.HONO_DOCS_NO_TIPS;

    Object.defineProperty(process.stdout, "isTTY", {
      value: false,
      configurable: true,
    });
    await checkAndNotify();
    assert.equal(requests, 6);
  } finally {
    process.stdout.write = origWrite;
    Object.defineProperty(process.stdout, "isTTY", {
      value: origIsTTY,
      configurable: true,
    });
    if (origXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = origXdg;
    if (origUrl === undefined) delete process.env.HONO_DOCS_NOTICE_API_URL;
    else process.env.HONO_DOCS_NOTICE_API_URL = origUrl;
    clearCache();
    server.close();
  }

  console.log("✔ All ruthless notifier tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
