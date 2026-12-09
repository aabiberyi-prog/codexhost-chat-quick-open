import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Script } from "node:vm";

import { getLowerExtension } from "../src/shared/constants.mjs";
import {
  extractAnchorPathsFromProse,
  parseCandidate,
} from "../src/shared/candidate-parser.mjs";
import { createOpenerService } from "../src/backend/opener.mjs";
import { createPathResolver } from "../src/backend/path-resolver.mjs";
import { activate as activateBackend } from "../src/backend/index.mjs";
import { createThreadCwdResolver } from "../src/backend/thread-cwd.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const distDir = path.join(projectRoot, "dist");
const manifestForTests = JSON.parse(
  await readFile(path.join(projectRoot, "manifest.json"), "utf8"),
);
const zipPath =
  process.env.ZIP_PATH ||
  path.join(projectRoot, "release", `chat-quick-open-${manifestForTests.version}.zip`);
const codexHostRepo = process.env.CODEXHOST_REPO || "";

test("constants & candidate-parser: sample project items, dotfiles, percent-encoded #L/%3A, CJK/spaced prose anchors", () => {
  // Dotfiles now return their dot-prefixed name as extension
  assert.equal(getLowerExtension(".env"), ".env");
  assert.equal(getLowerExtension("/repo/.gitignore"), ".gitignore");
  assert.equal(getLowerExtension("~/.zshrc"), ".zshrc");
  assert.equal(getLowerExtension("/Applications/Demo.app/"), ".app");
  assert.equal(getLowerExtension("."), "");
  assert.equal(getLowerExtension(".."), "");

  const realPaths = [
    "/Volumes/projects/demo/sample-project",
    "cover dark.png",
    "cover dark (1).png",
    "WB01.jpg",
    "WB01_480.jpg",
    "ACT01.jpg",
    "review/M01_v1.png",
    "review/M02_v1.png",
    "review/M03_v2.png",
    "~/.claude/skills/sample-skill/references/sample-case.md",
    "SKILL.md",
    "sample-project/Review Log.csv",
    ".env",
    ".gitignore",
  ];
  for (const raw of realPaths) {
    const parsed = parseCandidate(raw);
    assert.ok(parsed && parsed.kind === "path", `Expected path candidate for: ${raw}`);
  }

  const rejected = [
    "#FFFFFF",
    "#0f172a",
    "0.6.4.31",
    "1.51:1",
    "39 KB",
    "800²",
    "--no-verify",
    "-rf",
    "git status --short",
    "foo.txt; rm -rf /",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "chatgpt-library-file://abc",
    "codex-text-link://xyz",
    "vbscript:msgbox(1)",
    "\\\\server\\share\\file.txt",
    "//example.com/path",
    "3/22",
    "PNG/JPEG/WEBP",
    "renderLinkNode()",
    "a && b",
    "",
  ];
  for (const raw of rejected) {
    assert.equal(parseCandidate(raw), null, `Expected rejection for: ${raw}`);
  }

  // Percent-encoded #L12 in filename MUST stay literal, while real #L24 fragment becomes line 24
  const literalHash = parseCandidate("file:///tmp/note%23L12.txt");
  assert.equal(literalHash?.rawPath, "/tmp/note#L12.txt");
  assert.equal(literalHash?.line, undefined);

  const realFrag = parseCandidate("file:///tmp/note%23L12.txt#L24-L30");
  assert.equal(realFrag?.rawPath, "/tmp/note#L12.txt");
  assert.equal(realFrag?.line, 24);

  // Percent-encoded :12 in file:// URL stays literal; raw :line:col suffix parses cleanly
  const literalColon = parseCandidate("file:///tmp/photo%3A12.png");
  assert.equal(literalColon?.rawPath, "/tmp/photo:12.png");
  assert.equal(literalColon?.line, undefined);

  const colonWithLoc = parseCandidate("file:///tmp/photo%3A12.png:42:5");
  assert.equal(colonWithLoc?.rawPath, "/tmp/photo:12.png");
  assert.equal(colonWithLoc?.line, 42);
  assert.equal(colonWithLoc?.col, 5);

  // Codex chip line/col range syntax: path:10:2-12:4 and path:10-12
  const chipRange = parseCandidate("/Volumes/projects/demo/src/app.ts:10:2-12:4");
  assert.equal(chipRange?.rawPath, "/Volumes/projects/demo/src/app.ts");
  assert.equal(chipRange?.line, 10);
  assert.equal(chipRange?.col, 2);

  const lineRange = parseCandidate("src/app.ts:15-28");
  assert.equal(lineRange?.rawPath, "src/app.ts");
  assert.equal(lineRange?.line, 15);
  assert.equal(lineRange?.col, undefined);

  // Prose anchors support spaces and Unicode/CJK directories
  const proseAnchors = extractAnchorPathsFromProse(
    "输出在 /Volumes/projects/My Workspace/report.md 以及 /中文目录/方案/图.png 和 ~/.claude/skills/sample-skill/SKILL.md。",
  );
  assert.ok(proseAnchors.includes("/Volumes/projects/My Workspace/report.md"));
  assert.ok(proseAnchors.includes("/中文目录/方案/图.png"));
  assert.ok(proseAnchors.includes("~/.claude/skills/sample-skill/SKILL.md"));
});

test("PathResolver: multi-anchor layout, traversal guard, symlink escape guard, CWD reservation, mount breaker & processedIds", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cqo-fixture-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const demoDir = path.join(tmp, "projects", "demo");
    const projectDir = path.join(demoDir, "sample-project");
    const reviewDir = path.join(projectDir, "review");
    const skillDir = path.join(fakeHome, ".claude", "skills", "sample-skill");
    const refsDir = path.join(skillDir, "references");
    const cwdDir = path.join(tmp, "My Workspace");

    await mkdir(reviewDir, { recursive: true });
    await mkdir(refsDir, { recursive: true });
    await mkdir(cwdDir, { recursive: true });
    await writeFile(path.join(demoDir, "cover dark.png"), "png");
    await writeFile(path.join(projectDir, "WB01.jpg"), "jpg");
    await writeFile(path.join(projectDir, "WB01_480.jpg"), "jpg");
    await writeFile(path.join(projectDir, "ACT01.jpg"), "jpg");
    await writeFile(path.join(projectDir, "Review Log.csv"), "a,b\n1,2\n");
    await writeFile(path.join(reviewDir, "M01_v1.png"), "png");
    await writeFile(path.join(reviewDir, "M02_v1.png"), "png");
    await writeFile(path.join(reviewDir, "M03_v2.png"), "png");
    await writeFile(path.join(refsDir, "sample-case.md"), "# Case");
    await writeFile(path.join(skillDir, "SKILL.md"), "# Skill");
    await writeFile(path.join(cwdDir, "only-in-cwd.txt"), "cwd");
    await writeFile(path.join(tmp, "secret-outside.txt"), "secret");
    await symlink(path.join(tmp, "secret-outside.txt"), path.join(projectDir, "escape-link.txt"));

    // 1. All 11 fixture targets + traversal blocked + relative symlink escape blocked + relative extraSearchRoots ignored
    const resolver = createPathResolver({ homeDir: fakeHome });
    const anchors = [
      projectDir,
      "~/.claude/skills/sample-skill/references/sample-case.md",
    ];
    const res = await resolver.resolveBatch(
      {
        cwd: cwdDir,
        anchors,
        items: [
          { id: "i1", text: projectDir, precedingAnchorIndices: [0] },
          { id: "i2", text: "cover dark.png", precedingAnchorIndices: [0] },
          { id: "i3", text: "WB01.jpg", precedingAnchorIndices: [0] },
          { id: "i4", text: "WB01_480.jpg", precedingAnchorIndices: [0] },
          { id: "i5", text: "ACT01.jpg", precedingAnchorIndices: [0] },
          { id: "i6", text: "#FFFFFF", precedingAnchorIndices: [0] },
          { id: "i7", text: "review/M01_v1.png", precedingAnchorIndices: [0] },
          { id: "i8", text: "review/M02_v1.png", precedingAnchorIndices: [0] },
          { id: "i9", text: "review/M03_v2.png", precedingAnchorIndices: [0] },
          {
            id: "i10",
            text: "~/.claude/skills/sample-skill/references/sample-case.md",
            precedingAnchorIndices: [0, 1],
          },
          { id: "i11", text: "SKILL.md", precedingAnchorIndices: [0, 1] },
          { id: "i12", text: "sample-project/Review Log.csv", precedingAnchorIndices: [0, 1] },
          { id: "trav", text: "../secret-outside.txt", precedingAnchorIndices: [0] },
          { id: "symesc", text: "escape-link.txt", precedingAnchorIndices: [0] },
        ],
      },
      { extraSearchRoots: "relative/ignored" },
    );

    assert.equal(res.results.i1?.resolvedPath, projectDir);
    assert.equal(res.results.i2?.resolvedPath, path.join(demoDir, "cover dark.png"));
    assert.equal(res.results.i3?.resolvedPath, path.join(projectDir, "WB01.jpg"));
    assert.equal(res.results.i6, undefined);
    assert.equal(res.results.i7?.resolvedPath, path.join(reviewDir, "M01_v1.png"));
    assert.equal(res.results.i11?.resolvedPath, path.join(skillDir, "SKILL.md"));
    assert.equal(res.results.i12?.resolvedPath, path.join(projectDir, "Review Log.csv"));
    // Path traversal via `../` and symlink escaping outside baseDir MUST both be blocked
    assert.equal(res.results.trav, undefined);
    assert.equal(res.results.symesc, undefined);
    assert.equal(res.processedIds.length, 14);

    // 2. CWD reservation: even with 8 preceding/other anchors (16 potential anchor probes > 14),
    // `only-in-cwd.txt` MUST still resolve via reserved CWD slot!
    const manyAnchors = [];
    for (let i = 0; i < 8; i++) {
      const d = path.join(tmp, `anchor-${i}`);
      await mkdir(d, { recursive: true });
      manyAnchors.push(d);
    }
    const cwdRes = await resolver.resolveBatch(
      {
        cwd: cwdDir,
        anchors: manyAnchors,
        items: [
          {
            id: "cwdItem",
            text: "only-in-cwd.txt",
            precedingAnchorIndices: [0, 1, 2, 3, 4, 5, 6, 7],
          },
        ],
      },
      {},
    );
    assert.equal(cwdRes.results.cwdItem?.resolvedPath, path.join(cwdDir, "only-in-cwd.txt"));

    // 3. Hung mount timeout: timed-out item MUST be omitted from processedIds & trip circuit breaker,
    // AND anchor timeout MUST prevent relative items from being marked as processed (negative-cached)!
    let statCalls = 0;
    const hungResolver = createPathResolver({
      statTimeoutMs: 40,
      batchBudgetMs: 250,
      stat: (p) => {
        statCalls += 1;
        if (p.startsWith("/Volumes/hungnas")) {
          return new Promise(() => {}); // Simulate hung NFS stat
        }
        return stat(p);
      },
    });
    const hungRes = await hungResolver.resolveBatch(
      {
        anchors: ["/Volumes/hungnas/dir"],
        items: [
          { id: "h1", text: "/Volumes/hungnas/a.png", precedingAnchorIndices: [] },
          { id: "h2", text: "/Volumes/hungnas/b.png", precedingAnchorIndices: [] },
          { id: "h3", text: "/Volumes/hungnas/c.png", precedingAnchorIndices: [] },
          { id: "relHung", text: "photo.png", precedingAnchorIndices: [0] },
        ],
      },
      {},
    );
    assert.equal(hungRes.processedIds.includes("h1"), false);
    assert.equal(hungRes.processedIds.includes("relHung"), false);
    // Circuit breaker tripped after 2 timeouts, so h3 and anchor didn't even call stat()!
    assert.equal(statCalls, 2);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Opener security: .app/.service/.scptd bundles, LaunchServices exts, Mach-O binary, non-passive 0755 vs NFS 0777, action allowlist, remote web guard", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cqo-sec-"));
  const dataDir = path.join(tmp, "ext-data");
  try {
    const appBundle = path.join(tmp, "Evil.app");
    const serviceBundle = path.join(tmp, "Evil.service");
    const scptdBundle = path.join(tmp, "Evil.scptd");
    const cmdFile = path.join(tmp, "payload.command");
    const termFile = path.join(tmp, "profile.term");
    const dylibFile = path.join(tmp, "libx.dylib");
    const tclFile = path.join(tmp, "run.tcl");
    const classFile = path.join(tmp, "Main.class");
    const symlinkMd = path.join(tmp, "README.md");
    const extlessShebang = path.join(tmp, "runme");
    const machoBin = path.join(tmp, "compiled_tool");
    const fakeShMacho = path.join(tmp, "disguised.sh");
    const unknownExec = path.join(tmp, "payload.xyz");
    const nfsPhoto = path.join(tmp, "nfs-photo.jpg");
    const pyFile = path.join(tmp, "tool.py");
    const safeDoc = path.join(tmp, "notes.md");

    await mkdir(appBundle, { recursive: true });
    await mkdir(serviceBundle, { recursive: true });
    await mkdir(scptdBundle, { recursive: true });
    await writeFile(cmdFile, "#!/bin/sh\necho pwn\n");
    await writeFile(termFile, "<plist/>");
    await writeFile(dylibFile, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00]));
    await writeFile(tclFile, "puts hi\n");
    await writeFile(classFile, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00]));
    await symlink(cmdFile, symlinkMd);
    await writeFile(extlessShebang, "#!/bin/sh\necho bin\n");
    await chmod(extlessShebang, 0o755);
    await writeFile(machoBin, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]));
    await chmod(machoBin, 0o755);
    await writeFile(fakeShMacho, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]));
    await chmod(fakeShMacho, 0o755);
    await writeFile(unknownExec, "plain content");
    await chmod(unknownExec, 0o755);
    await writeFile(nfsPhoto, "fake-jpg");
    await chmod(nfsPhoto, 0o777);
    await writeFile(pyFile, "print('hi')\n");
    await writeFile(safeDoc, "# safe\n");

    const calls = [];
    const opener = createOpenerService({
      platform: "darwin",
      dataDir,
      spawnDetached: async (cmd, args) => {
        calls.push({ cmd, args });
      },
    });

    // 1. .app / .service / .scptd directory bundles MUST be guarded (revealed in Finder, NOT executed)
    for (const bundle of [appBundle, serviceBundle, scptdBundle]) {
      const bundleRes = await opener.openTarget(
        { kind: "dir", target: bundle, action: "system" },
        { safeExecutableGuard: true },
      );
      assert.equal(bundleRes.guarded, true, `Expected bundle guard for ${bundle}`);
      assert.equal(bundleRes.effectiveAction, "reveal");
      assert.deepEqual(calls.at(-1), { cmd: "/usr/bin/open", args: ["-R", bundle] });
    }

    // 2. LaunchServices executable extensions (.term, .dylib, .tcl, .class) MUST be guarded
    for (const target of [termFile, dylibFile, tclFile, classFile]) {
      const extRes = await opener.openTarget(
        { kind: "file", target, action: "system" },
        { safeExecutableGuard: true, codeFileEditor: "system" },
      );
      assert.equal(extRes.guarded, true, `Expected guard for ${target}`);
      assert.equal(extRes.effectiveAction, "reveal");
    }

    // 3. Symlink README.md -> payload.command MUST be caught via realpath & guarded
    const symRes = await opener.openTarget(
      { kind: "file", target: symlinkMd, action: "system" },
      { safeExecutableGuard: true, codeFileEditor: "system" },
    );
    assert.equal(symRes.guarded, true);
    assert.equal(symRes.effectiveAction, "reveal");

    // 4. Extensionless executable with #! / 0o755 MUST be guarded
    const binRes = await opener.openTarget(
      { kind: "file", target: extlessShebang, action: "system" },
      { safeExecutableGuard: true, codeFileEditor: "system" },
    );
    assert.equal(binRes.guarded, true);
    assert.equal(binRes.effectiveAction, "reveal");

    // 5. Compiled Mach-O binaries (even when named .sh and Cursor/VSCode is available!) MUST reveal, NEVER open as text script
    for (const binTarget of [machoBin, fakeShMacho]) {
      const mRes = await opener.openTarget(
        { kind: "file", target: binTarget, action: "system" },
        { safeExecutableGuard: true, codeFileEditor: "auto" },
      );
      assert.equal(mRes.guarded, true, `Expected binary guard for ${binTarget}`);
      assert.equal(mRes.effectiveAction, "reveal");
    }

    // 6. Unknown non-passive extension with 0o755 MUST be guarded, while passive NFS 0o777 .jpg MUST open normally
    const xyzRes = await opener.openTarget(
      { kind: "file", target: unknownExec, action: "system" },
      { safeExecutableGuard: true, codeFileEditor: "system" },
    );
    assert.equal(xyzRes.guarded, true);
    assert.equal(xyzRes.effectiveAction, "reveal");

    const jpgRes = await opener.openTarget(
      { kind: "file", target: nfsPhoto, action: "system" },
      { safeExecutableGuard: true },
    );
    assert.equal(jpgRes.guarded, false);
    assert.equal(jpgRes.effectiveAction, "system");

    // 7. .py with editor unavailable MUST fall back to reveal (NOT system `open`)
    const pyRes = await opener.openTarget(
      { kind: "file", target: pyFile, action: "editor" },
      { safeExecutableGuard: true, codeFileEditor: "system" },
    );
    assert.equal(pyRes.effectiveAction, "reveal");
    assert.equal(pyRes.guarded, true);

    // 8. Unknown action MUST be rejected
    await assert.rejects(
      () => opener.openTarget({ kind: "file", target: safeDoc, action: "exec_raw" }, {}),
      /Unsupported local open action/u,
    );

    // 9. Remote non-loopback web client MUST be blocked from popping local OS windows
    await assert.rejects(
      () =>
        opener.openTarget(
          { kind: "file", target: safeDoc, action: "system", clientIsLoopback: false },
          {},
        ),
      /non-loopback/u,
    );

    // 10. Unsafe URL schemes MUST be rejected
    await assert.rejects(
      () => opener.openTarget({ kind: "url", target: "javascript:alert(1)" }, {}),
      /Blocked URL scheme/u,
    );

    await opener.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Backend activate: hung readSettings falls back cleanly within 1s cap (never triggers 10s SIGKILL)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cqo-backend-timeout-"));
  try {
    const sampleFile = path.join(tmp, "ok.txt");
    await writeFile(sampleFile, "hello");
    const handlers = new Map();
    const dispose = await activateBackend({
      extensionId: "chat-quick-open",
      extensionDir: tmp,
      dataDir: path.join(tmp, "data"),
      readSettings: () => new Promise(() => {}), // Simulate hung host settings read
      writeSettings: async (v) => v,
      handle: (name, fn) => handlers.set(name, fn),
    });
    const started = Date.now();
    const res = await handlers.get("resolveBatch")({
      anchors: [tmp],
      items: [{ id: "f1", text: "ok.txt", precedingAnchorIndices: [0] }],
    });
    const elapsed = Date.now() - started;
    assert.equal(res.results.f1?.resolvedPath, sampleFile);
    assert.ok(elapsed < 2500, `Expected <2500ms fallback, got ${elapsed}ms`);
    await dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Account-safety static audit: zero network APIs, zero credential reads, zero syncSettings override", async () => {
  const bundles = [
    path.join(distDir, "desktop.js"),
    path.join(distDir, "web", "index.mjs"),
    path.join(distDir, "backend", "index.mjs"),
  ];
  const forbiddenPatterns = [
    /\bfetch\s*\(/u,
    /\bXMLHttpRequest\b/u,
    /\bWebSocket\b/u,
    /\bsendBeacon\b/u,
    /\bauth\.json\b/u,
    /\bcli-credentials\.json\b/u,
    /\bsyncSettings\b/u,
    /\binnerHTML\b/u,
    /\bouterHTML\b/u,
    /\bdocument\.write\b/u,
    /\beval\s*\(/u,
    /\bnew Function\b/u,
    /shell\s*:\s*true/u,
    /https?:\/\/(?!www\.w3\.org)/u,
  ];
  for (const filePath of bundles) {
    const code = await readFile(filePath, "utf8");
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(code),
        false,
        `Forbidden pattern ${pattern} matched in ${path.basename(filePath)}`,
      );
    }
  }
});

test("Codex Desktop webview.asar DOM contract check", async () => {
  const asarPath = "/Applications/ChatGPT.app/Contents/Resources/webview.asar";
  const exists = await stat(asarPath).catch(() => null);
  if (!exists) return;
  const content = (await readFile(asarPath)).toString("latin1");
  assert.ok(content.includes("data-markdown-copy"), "Expected data-markdown-copy in webview.asar");
  assert.ok(content.includes("inline-code"), "Expected inline-code marker in webview.asar");
  assert.ok(content.includes("data-prompt-link-href"), "Expected data-prompt-link-href in webview.asar");
});

test("CodexHost real runtime contract: ZIP install, discovery, icon/screenshots, asset policy, and strict backend execution", async (t) => {
  if (!codexHostRepo) {
    t.skip("Set CODEXHOST_REPO to run CodexHost runtime contract integration tests");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const sharedContractsUrl = pathToFileURL(
    path.join(codexHostRepo, "packages/shared-contracts/dist/index.js"),
  ).href;
  const pluginFilesUrl = pathToFileURL(
    path.join(codexHostRepo, "packages/harness-plugin-files/dist/index.js"),
  ).href;

  const { parseHostExtensionManifest } = await import(sharedContractsUrl);
  const {
    discoverHostExtensions,
    installHostExtension,
    readHostExtensionAsset,
    readHostExtensionBackend,
    uninstallHostExtension,
  } = await import(pluginFilesUrl);

  const manifestRaw = JSON.parse(await readFile(path.join(distDir, "manifest.json"), "utf8"));
  const parsed = parseHostExtensionManifest(manifestRaw);
  assert.equal(parsed.state, "valid", parsed.state === "valid" ? "" : parsed.error);
  assert.equal(parsed.manifest.version, manifestForTests.version);

  const tmpHostDataDir = await mkdtemp(path.join(os.tmpdir(), "cqo-host-install-"));
  try {
    const zipBuffer = await readFile(zipPath);
    const installed = await installHostExtension({
      dataDir: tmpHostDataDir,
      source: { type: "zip", zipBuffer },
    });
    assert.equal(installed.id, "chat-quick-open");

    const discovery = await discoverHostExtensions(tmpHostDataDir, {
      includeIcon: true,
      includeScreenshots: true,
    });
    assert.deepEqual(discovery.diagnostics, []);
    const found = discovery.extensions.find((ext) => ext.id === "chat-quick-open");
    assert.ok(found && found.state === "valid");
    assert.ok(found.iconDataUrl?.startsWith("data:image/png;base64,"));
    assert.equal(found.screenshotDataUrls?.length, 3);

    await assert.rejects(() =>
      readHostExtensionAsset({
        dataDir: tmpHostDataDir,
        id: installed.id,
        activationId: installed.activationId,
        digest: installed.digest,
        path: "backend/index.mjs",
      }),
    );

    const backendDesc = await readHostExtensionBackend({
      dataDir: tmpHostDataDir,
      id: installed.id,
      activationId: installed.activationId,
      digest: installed.digest,
    });
    assert.ok(backendDesc?.scriptPath);
    assert.equal(
      createHash("sha256").update(await readFile(backendDesc.scriptPath)).digest("hex"),
      backendDesc.hash,
    );

    const probeScript = `
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(process.argv[1]).href);
      const handlers = new Map();
      const dispose = await mod.activate({
        extensionId: "chat-quick-open",
        extensionDir: process.argv[2],
        dataDir: process.argv[3],
        readSettings: async () => ({}),
        writeSettings: async (v) => v,
        handle: (name, fn) => handlers.set(name, fn),
      });
      const hasSyncSettings = handlers.has("syncSettings");
      const health = await handlers.get("health")();
      const batch = await handlers.get("resolveBatch")({
        anchors: [process.argv[2]],
        items: [
          { id: "m", text: "manifest.json", precedingAnchorIndices: [0] },
          { id: "hex", text: "#FFFFFF", precedingAnchorIndices: [0] },
        ],
      });
      await dispose();
      process.stdout.write(JSON.stringify({ hasSyncSettings, health, batch }));
    `;
    const out = execFileSync(
      process.execPath,
      [
        "--unhandled-rejections=strict",
        "--max-old-space-size=128",
        "--input-type=module",
        "--eval",
        probeScript,
        "--",
        backendDesc.scriptPath,
        backendDesc.directory,
        path.join(tmpHostDataDir, "host-extension-data", "chat-quick-open"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    const parsedOut = JSON.parse(out);
    assert.equal(parsedOut.hasSyncSettings, false);
    assert.equal(parsedOut.health.platform, process.platform);
    assert.equal(
      parsedOut.batch.results.m?.resolvedPath,
      path.join(backendDesc.directory, "manifest.json"),
    );
    assert.deepEqual(parsedOut.batch.processedIds.sort(), ["hex", "m"]);

    const removed = await uninstallHostExtension({
      dataDir: tmpHostDataDir,
      id: installed.id,
      removeData: true,
    });
    assert.equal(removed, true);
  } finally {
    await rm(tmpHostDataDir, { recursive: true, force: true });
  }
});

test("Real Codex Desktop DOM integration: inline-code, file-reference chip, zero-rect portal, hover cleanup, streaming recovery, outer-invalid unwrap, live sidebar & detached-node leak", async (t) => {
  if (!codexHostRepo) {
    t.skip("Set CODEXHOST_REPO to run jsdom Desktop integration tests");
    return;
  }
  const jsdomPath = pathToFileURL(
    path.join(codexHostRepo, "node_modules/jsdom/lib/api.js"),
  ).href;
  const { JSDOM } = await import(jsdomPath);

  // Exact real Codex Desktop markup: span[data-markdown-copy="inline-code"], span[data-prompt-link-href],
  // [data-file-reference data-inline-mention-interactive=""], zero-rect portal inside visible composer,
  // outer invalid prompt-link wrapping valid inner inline-code, code-block span (ignored), hidden pane!
  const dom = new JSDOM(
    `<!doctype html><html lang="zh-CN" data-theme="light"><body>
      <div class="composer-wrap" style="display: none"><div data-above-composer-conversation-id="hidden-thread"></div></div>
      <div class="composer-wrap" id="visible-composer"><div id="zero-rect-portal" data-above-composer-conversation-id="thread-active"></div></div>
      <div class="thread-scroll-container" hidden>
        <div data-turn-key="hidden-turn"><span data-markdown-copy="inline-code">/hidden/old.png</span></div>
      </div>
      <div class="thread-scroll-container" id="visible-scroll">
        <div data-turn-key="turn-1">
          <p>Dir: <span data-markdown-copy="inline-code">/Volumes/projects/demo/sample-project</span></p>
          <p>Hex <span data-markdown-copy="inline-code">#FFFFFF</span>, images:
            <span data-markdown-copy="inline-code">WB01.jpg</span>,
            <span data-prompt-link-href="file:///Volumes/projects/demo/sample-project/review/M01_v1.png">M01_v1.png</span>
          </p>
          <p>Native chip:
            <span id="file-chip" data-file-reference="" role="button" data-inline-mention-interactive="" data-markdown-copy-text="/Volumes/projects/demo/sample-project/src/app.ts:10:2-12:4">app.ts</span>
          </p>
          <p>Nested invalid outer:
            <span data-prompt-link-href="chatgpt-library-file://lib123"><span id="inner-valid" data-markdown-copy="inline-code">WB01.jpg</span></span>
          </p>
          <div data-markdown-copy="code-block"><span data-markdown-copy="inline-code">WB01.jpg</span></div>
          <p>Link: <span data-markdown-copy="inline-code">https://example.com/docs</span></p>
          <p id="unmarked-prose">Plain text</p>
        </div>
      </div>
    </body></html>`,
    { url: "app://-/index.html" },
  );

  // Simulate real Chromium layout rects: body, visible composer, and visible scroll container have non-zero rects,
  // while the portal element itself has 0 rects (matching real Codex Desktop)!
  const fakeRect = [{ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }];
  dom.window.document.body.getClientRects = () => fakeRect;
  dom.window.document.getElementById("visible-composer").getClientRects = () => fakeRect;
  dom.window.document.getElementById("zero-rect-portal").getClientRects = () => [];
  dom.window.document.getElementById("visible-scroll").getClientRects = () => fakeRect;

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevMutationObserver = globalThis.MutationObserver;
  Object.defineProperty(dom.window.navigator, "platform", { value: "MacIntel", configurable: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.MutationObserver = dom.window.MutationObserver;

  try {
    const desktopCode = await readFile(path.join(distDir, "desktop.js"), "utf8");
    const factory = new Script(`(function (define) { "use strict";\n${desktopCode}\n})`).runInThisContext();
    let definition;
    factory((def) => {
      definition = def;
    });

    // Host-faithful strong Map for mark/unmark to verify detached-DOM leak fix!
    const hostMarkedMap = new Map();
    const openCalls = [];
    const batchCalls = [];
    let delayNextBatch = null;

    const inactiveRowEl = dom.window.document.createElement("div");
    inactiveRowEl.setAttribute("data-app-action-sidebar-thread-active", "false");
    const activeRowEl = dom.window.document.createElement("div");
    activeRowEl.setAttribute("data-app-action-sidebar-thread-active", "true");
    const thread2RowEl = dom.window.document.createElement("div");
    thread2RowEl.setAttribute("data-app-action-sidebar-thread-active", "false");
    dom.window.document.body.append(inactiveRowEl, activeRowEl, thread2RowEl);
    let emitRows;

    const mockApi = {
      id: "chat-quick-open",
      apiVersion: 1,
      signal: new AbortController().signal,
      sidebar: {
        observeRows(cb) {
          emitRows = cb;
          cb([
            { threadId: "hidden-thread", isLocal: true, element: inactiveRowEl },
            { threadId: "thread-active", isLocal: true, element: activeRowEl },
            { threadId: "thread-2", isLocal: true, element: thread2RowEl },
          ]);
          return () => {};
        },
      },
      threads: {
        watchTree(cb) {
          cb({
            revision: 1,
            parents: {},
            nodes: {
              "thread-active": { harnessId: "claude-code", status: "idle", archived: false },
              "thread-2": { harnessId: "claude-code", status: "idle", archived: false },
            },
            truncated: false,
          });
          return () => {};
        },
      },
      dom: {
        mount(node, parent, position = "append") {
          parent[position](node);
        },
        mark(el, name) {
          const key = `data-cx-chat-quick-open-${name}`;
          el.setAttribute(key, "");
          const bucket = hostMarkedMap.get(el) || new Set();
          bucket.add(key);
          hostMarkedMap.set(el, bucket);
        },
        unmark(el, name) {
          const key = `data-cx-chat-quick-open-${name}`;
          el.removeAttribute(key);
          const bucket = hostMarkedMap.get(el);
          if (bucket) {
            bucket.delete(key);
            if (bucket.size === 0) hostMarkedMap.delete(el);
          }
        },
      },
      storage: {
        async get() {
          return {};
        },
        async set(v) {
          return v;
        },
        onChange() {
          return () => {};
        },
      },
      backend: {
        async invoke(method, params) {
          if (method === "health") {
            return { platform: "darwin", quickLookSupported: true, editors: { cursor: true, vscode: false } };
          }
          if (method === "resolveBatch") {
            batchCalls.push(params);
            if (delayNextBatch) {
              const gate = delayNextBatch;
              delayNextBatch = null;
              await gate;
            }
            const results = {};
            const processedIds = [];
            for (const item of params.items) {
              processedIds.push(item.id);
              if (item.text === "/Volumes/projects/demo/sample-project") {
                results[item.id] = {
                  resolvedPath: "/Volumes/projects/demo/sample-project",
                  kind: "dir",
                  category: "dir",
                  size: 0,
                  isImage: false,
                  isCode: false,
                  isExecutable: false,
                };
              } else if (item.text === "WB01.jpg") {
                results[item.id] = {
                  resolvedPath: `/${params.threadId}/WB01.jpg`,
                  kind: "file",
                  category: "image",
                  size: 111726,
                  mtimeMs: 1,
                  isImage: true,
                  isCode: false,
                  isExecutable: false,
                };
              } else if (item.text.includes("M01_v1.png")) {
                results[item.id] = {
                  resolvedPath: "/Volumes/projects/demo/sample-project/review/M01_v1.png",
                  kind: "file",
                  category: "image",
                  size: 1786407,
                  mtimeMs: 1,
                  isImage: true,
                  isCode: false,
                  isExecutable: false,
                };
              } else if (item.text.includes("app.ts")) {
                results[item.id] = {
                  resolvedPath: "/Volumes/projects/demo/sample-project/src/app.ts",
                  kind: "file",
                  category: "code",
                  size: 512,
                  mtimeMs: 1,
                  line: 10,
                  col: 2,
                  isImage: false,
                  isCode: true,
                  isExecutable: false,
                };
              }
            }
            return { threadCwd: "/Volumes/projects/My Workspace", results, processedIds, elapsedMs: 3 };
          }
          if (method === "readImagePreview") {
            return { mimeType: "image/jpeg", dataUrl: "data:image/jpeg;base64,AA==", size: 100, scaled: true };
          }
          if (method === "openTarget") {
            openCalls.push(params);
            return { ok: true, effectiveAction: params.action || "system" };
          }
          return null;
        },
      },
      track() {},
    };

    const dispose = await definition.activate(mockApi);
    await new Promise((r) => setTimeout(r, 150));

    // Must resolve visible active thread via zero-rect portal inside visible composer (never hidden-thread!)
    assert.equal(batchCalls[0]?.threadId, "thread-active");
    assert.equal(dom.window.__cqoDiag?.version, manifestForTests.version);
    const hiddenSpan = dom.window.document.querySelector('[data-turn-key="hidden-turn"] span');
    assert.equal(hiddenSpan.hasAttribute("data-cx-chat-quick-open-link"), false);

    // Visible inline-code spans, prompt-link-href, native file-reference chip, and inner-valid child MUST be marked;
    // hex & code-block MUST NOT
    const turnSpans = [...dom.window.document.querySelectorAll('[data-turn-key="turn-1"] span')];
    const dirSpan = turnSpans[0];
    const hexSpan = turnSpans[1];
    const wbSpan = turnSpans[2];
    const m01Span = turnSpans[3];
    const chipSpan = dom.window.document.getElementById("file-chip");
    const innerValidSpan = dom.window.document.getElementById("inner-valid");
    const codeBlockInnerSpan = dom.window.document.querySelector('[data-markdown-copy="code-block"] span');
    const urlSpan = turnSpans.find((s) => s.textContent === "https://example.com/docs");
    const unmarkedProse = dom.window.document.getElementById("unmarked-prose");

    assert.equal(dirSpan.hasAttribute("data-cx-chat-quick-open-kind-dir"), true);
    assert.equal(hexSpan.hasAttribute("data-cx-chat-quick-open-link"), false);
    assert.equal(wbSpan.hasAttribute("data-cx-chat-quick-open-kind-image"), true);
    assert.equal(m01Span.hasAttribute("data-cx-chat-quick-open-kind-image"), true);
    assert.equal(chipSpan.hasAttribute("data-cx-chat-quick-open-native"), true);
    assert.equal(innerValidSpan.hasAttribute("data-cx-chat-quick-open-kind-image"), true);
    assert.equal(codeBlockInnerSpan.hasAttribute("data-cx-chat-quick-open-link"), false);
    assert.equal(urlSpan.hasAttribute("data-cx-chat-quick-open-kind-url"), true);

    // Hover suppression regression checks:
    // (a) pointerover sets hovering, pointerout clears it
    m01Span.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), true);
    m01Span.dispatchEvent(new dom.window.Event("pointerout", { bubbles: true }));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), false);

    // (b) pointerover moving directly to an unmarked element (without pointerout) clears hovering
    m01Span.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), true);
    unmarkedProse.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), false);

    // (c) pointercancel and focusin clear hovering
    m01Span.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    dom.window.document.dispatchEvent(new dom.window.Event("pointercancel", { bubbles: true }));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), false);

    m01Span.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    unmarkedProse.dispatchEvent(new dom.window.Event("focusin", { bubbles: true }));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), false);

    // (d) hovered target detached BEFORE 220ms hover delay fires MUST clear hovering (never stick!)
    const tempHover = dom.window.document.createElement("span");
    tempHover.setAttribute("data-markdown-copy", "inline-code");
    tempHover.textContent = "WB01.jpg";
    dom.window.document.querySelector('[data-turn-key="turn-1"]').append(tempHover);
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(tempHover.hasAttribute("data-cx-chat-quick-open-link"), true);
    tempHover.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), true);
    tempHover.remove();
    await new Promise((r) => setTimeout(r, 270));
    assert.equal(dom.window.document.documentElement.hasAttribute("data-cx-chat-quick-open-hovering"), false);

    // Streaming unmark & recovery: setting data-streaming="true" unmarks node, clearing it re-marks with unchanged text!
    const turnEl = dom.window.document.querySelector('[data-turn-key="turn-1"]');
    turnEl.setAttribute("data-streaming", "true");
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(wbSpan.hasAttribute("data-cx-chat-quick-open-link"), false);
    turnEl.removeAttribute("data-streaming");
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(wbSpan.hasAttribute("data-cx-chat-quick-open-link"), true);

    // Clicking span[data-markdown-copy="inline-code"] opens lightbox with 2 unique images in DOM order & moves focus in
    wbSpan.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dom.window.document.querySelector(".cqo-lb-count")?.textContent, "1 / 2");
    assert.ok(dom.window.document.querySelector(".cqo-lb-backdrop")?.contains(dom.window.document.activeElement));
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(dom.window.document.querySelector(".cqo-lb-backdrop"), null);

    // Test late-response cross-thread race & live sidebar active flip (without observeRows firing!)
    let releaseLateBatch;
    delayNextBatch = new Promise((r) => {
      releaseLateBatch = r;
    });
    const raceSpan = dom.window.document.createElement("span");
    raceSpan.setAttribute("data-markdown-copy", "inline-code");
    raceSpan.textContent = "WB01.jpg";
    turnEl.append(raceSpan);
    await new Promise((r) => setTimeout(r, 230));

    // Switch active thread ONLY via live DOM attributes (no observeRows re-emit!), AND remove composer portal
    // so readActiveThreadId MUST read thread2RowEl[data-app-action-sidebar-thread-active="true"] live!
    const activePortal = dom.window.document.getElementById("zero-rect-portal");
    activePortal.remove();
    activeRowEl.setAttribute("data-app-action-sidebar-thread-active", "false");
    thread2RowEl.setAttribute("data-app-action-sidebar-thread-active", "true");

    // Clicking stale dirSpan BEFORE scan completes MUST refuse to open and unmark it!
    const openCountBeforeMismatch = openCalls.length;
    dirSpan.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openCalls.length, openCountBeforeMismatch);
    assert.equal(dirSpan.hasAttribute("data-cx-chat-quick-open-link"), false);

    // Release late batch from thread-active and let thread-2 scan finish
    releaseLateBatch();
    await new Promise((r) => setTimeout(r, 280));

    // Clicking raceSpan must open /thread-2/WB01.jpg, NEVER stale /thread-active/WB01.jpg!
    raceSpan.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0, metaKey: true }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(openCalls.at(-1)?.target, "/thread-2/WB01.jpg");

    // Detached DOM leak regression: remove turn-1 and trigger scan -> hostMarkedMap must drop to 0!
    turnEl.remove();
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(hostMarkedMap.size, 0, "Host strong Map must not retain detached DOM nodes");

    await dispose();
    assert.equal(dom.window.__cqoDiag, undefined);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
    globalThis.MutationObserver = prevMutationObserver;
    dom.window.close();
  }
});

test("Real CH Web DOM integration: body[data-ds-dark-theme], <code><button>, non-loopback remote guard, fail-closed null session", async (t) => {
  if (!codexHostRepo) {
    t.skip("Set CODEXHOST_REPO to run jsdom CH Web integration tests");
    return;
  }
  const jsdomPath = pathToFileURL(
    path.join(codexHostRepo, "node_modules/jsdom/lib/api.js"),
  ).href;
  const { JSDOM } = await import(jsdomPath);

  const dom = new JSDOM(
    `<!doctype html><html lang="zh-CN"><body data-ds-dark-theme="">
      <div data-cx-region="app">
        <main data-cx-region="conversation">
          <article>
            <p>Native: <code><button type="button">/Volumes/projects/demo/sample-project/WB01.jpg</button></code></p>
            <p>Relative: <code>review/M01_v1.png</code></p>
            <p>Web URL: <code>https://example.com/guide</code></p>
          </article>
        </main>
      </div>
    </body></html>`,
    { url: "http://192.168.1.50:49859/" },
  );

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevMutationObserver = globalThis.MutationObserver;
  Object.defineProperty(dom.window.navigator, "platform", { value: "MacIntel", configurable: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.MutationObserver = dom.window.MutationObserver;

  try {
    const webModule = await import(pathToFileURL(path.join(distDir, "web", "index.mjs")).href);

    let activeSession = {
      id: "sess-1",
      title: "Test",
      cwd: "/Volumes/projects/demo/sample-project",
      workspaceId: "ws-1",
      isBlank: false,
      isRemote: false,
      running: false,
    };
    let sessionListener;
    const openCalls = [];
    const batchCalls = [];

    const mockWebApi = {
      id: "chat-quick-open",
      apiVersion: 1,
      signal: new AbortController().signal,
      dom: {
        mount(target, position = "append") {
          const parent =
            typeof target === "string"
              ? dom.window.document.querySelector(`[data-cx-region="${target}"]`)
              : target;
          if (!parent) return undefined;
          const container = dom.window.document.createElement("div");
          parent[position](container);
          return {
            container,
            dispose() {
              container.remove();
            },
          };
        },
        mark(el, name) {
          el.setAttribute(`data-cx-ext-chat-quick-open-${name}`, "");
        },
        unmark(el, name) {
          el.removeAttribute(`data-cx-ext-chat-quick-open-${name}`);
        },
      },
      session: {
        getActive: () => activeSession,
        onChange(cb) {
          sessionListener = cb;
          return () => {};
        },
      },
      storage: {
        async get() {
          return {};
        },
        async set(v) {
          return v;
        },
        onChange() {
          return () => {};
        },
      },
      backend: {
        async invoke(method, params) {
          if (method === "health") {
            return { platform: "darwin", quickLookSupported: true, editors: { cursor: true, vscode: false } };
          }
          if (method === "resolveBatch") {
            batchCalls.push(params);
            const results = {};
            const processedIds = [];
            for (const item of params.items) {
              processedIds.push(item.id);
              results[item.id] = {
                resolvedPath: `${params.cwd}/${item.text.replace(/^.*\//u, "")}`,
                kind: "file",
                category: "image",
                size: 1234,
                mtimeMs: 1,
                isImage: true,
                isCode: false,
                isExecutable: false,
              };
            }
            return { threadCwd: params.cwd, results, processedIds, elapsedMs: 2 };
          }
          if (method === "readImagePreview") {
            return { mimeType: "image/jpeg", dataUrl: "data:image/jpeg;base64,AA==", size: 100, scaled: true };
          }
          if (method === "openTarget") {
            openCalls.push(params);
            return { ok: true };
          }
          return null;
        },
      },
      track() {},
    };

    const dispose = await webModule.activate(mockWebApi);
    await new Promise((r) => setTimeout(r, 150));

    const codes = [...dom.window.document.querySelectorAll("code")];
    // <code><button> detected as native!
    assert.equal(codes[0].hasAttribute("data-cx-ext-chat-quick-open-native"), true);
    assert.equal(codes[1].hasAttribute("data-cx-ext-chat-quick-open-link"), true);

    // Non-loopback remote web browser (192.168.1.50): clicking image opens lightbox (NOT local OS app),
    // and overlay adopts dark theme from body[data-ds-dark-theme]!
    codes[1].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dom.window.document.querySelector(".cqo-overlay-root")?.getAttribute("data-cqo-theme"), "dark");
    assert.ok(dom.window.document.querySelector(".cqo-lb-backdrop"));
    assert.equal(openCalls.length, 0);

    // Close lightbox and verify Cmd+Click does NOT invoke local host openTarget on remote browser
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    codes[1].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0, metaKey: true }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(openCalls.length, 0);

    // Remote CH Web clicking an https:// URL MUST open in the client browser via window.open, NOT host openTarget!
    const winOpenCalls = [];
    dom.window.open = (url, target, features) => {
      winOpenCalls.push({ url, target, features });
      return null;
    };
    codes[2].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(openCalls.length, 0);
    assert.deepEqual(winOpenCalls, [
      { url: "https://example.com/guide", target: "_blank", features: "noopener,noreferrer" },
    ]);

    // Null session (fail-closed): strips all local marks and makes zero resolveBatch calls!
    const countBeforeNull = batchCalls.length;
    activeSession = null;
    sessionListener?.(null);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(batchCalls.length, countBeforeNull);
    assert.equal(codes[1].hasAttribute("data-cx-ext-chat-quick-open-link"), false);

    await dispose();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
    globalThis.MutationObserver = prevMutationObserver;
    dom.window.close();
  }
});
