import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const distDir = path.join(projectRoot, "dist");
const releaseDir = path.join(projectRoot, "release");

function findEsbuild() {
  const candidates = [
    process.env.ESBUILD_BIN,
    path.join(projectRoot, "node_modules", ".bin", "esbuild"),
    process.env.CODEXHOST_REPO
      ? path.join(process.env.CODEXHOST_REPO, "node_modules", ".bin", "esbuild")
      : null,
    "esbuild",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  throw new Error("Could not locate esbuild binary (set ESBUILD_BIN or install esbuild)");
}

const esbuildBin = findEsbuild();

function runEsbuild(args) {
  execFileSync(esbuildBin, args, { stdio: "inherit" });
}

async function generateIconPng(targetPath) {
  const pythonScript = `
import math, struct, sys, zlib

W = H = 256
out_path = sys.argv[1]

def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else (hi if v > hi else v)

def smoothstep(e0, e1, x):
    t = clamp((x - e0) / (e1 - e0))
    return t * t * (3.0 - 2.0 * t)

def sdf_rounded_box(px, py, cx, cy, bx, by, r):
    qx = abs(px - cx) - bx + r
    qy = abs(py - cy) - by + r
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - r

def sdf_segment(px, py, ax, ay, bx, by):
    pax, pay = px - ax, py - ay
    bax, bay = bx - ax, by - ay
    h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay))
    return math.hypot(pax - bax * h, pay - bay * h)

rows = bytearray()
for y in range(H):
    rows.append(0)
    for x in range(W):
        px = x + 0.5
        py = y + 0.5

        d_bg = sdf_rounded_box(px, py, 128.0, 128.0, 112.0, 112.0, 48.0)
        bg_alpha = 1.0 - smoothstep(-0.75, 0.75, d_bg)
        if bg_alpha <= 0.001:
            rows.extend((0, 0, 0, 0))
            continue

        grad = clamp((py - 16.0) / 224.0)
        r = 34.0 * (1.0 - grad) + 21.0 * grad
        g = 36.0 * (1.0 - grad) + 23.0 * grad
        b = 42.0 * (1.0 - grad) + 28.0 * grad

        d_border = abs(d_bg + 2.5) - 1.2
        border_a = (1.0 - smoothstep(-0.7, 0.7, d_border)) * 0.22
        r = r * (1.0 - border_a) + 255.0 * border_a
        g = g * (1.0 - border_a) + 255.0 * border_a
        b = b * (1.0 - border_a) + 255.0 * border_a

        d_doc_box = sdf_rounded_box(px, py, 112.0, 138.0, 50.0, 58.0, 14.0)
        in_cutout = (px > 120.0 and py < 126.0)
        d_doc_stroke = abs(d_doc_box) - 5.5
        doc_a = 0.0 if in_cutout else (1.0 - smoothstep(-0.75, 0.75, d_doc_stroke))

        d_line1 = sdf_segment(px, py, 86.0, 148.0, 124.0, 148.0) - 4.8
        d_line2 = sdf_segment(px, py, 86.0, 170.0, 136.0, 170.0) - 4.8
        lines_a = max(
            1.0 - smoothstep(-0.75, 0.75, d_line1),
            1.0 - smoothstep(-0.75, 0.75, d_line2),
        ) * 0.55

        d_shaft = sdf_segment(px, py, 126.0, 124.0, 184.0, 66.0) - 6.0
        d_head1 = sdf_segment(px, py, 142.0, 66.0, 184.0, 66.0) - 6.0
        d_head2 = sdf_segment(px, py, 184.0, 66.0, 184.0, 108.0) - 6.0
        arrow_a = max(
            1.0 - smoothstep(-0.75, 0.75, d_shaft),
            1.0 - smoothstep(-0.75, 0.75, d_head1),
            1.0 - smoothstep(-0.75, 0.75, d_head2),
        )

        fg = max(doc_a, lines_a)
        r = r * (1.0 - fg) + 236.0 * fg
        g = g * (1.0 - fg) + 239.0 * fg
        b = b * (1.0 - fg) + 244.0 * fg

        r = r * (1.0 - arrow_a) + 255.0 * arrow_a
        g = g * (1.0 - arrow_a) + 255.0 * arrow_a
        b = b * (1.0 - arrow_a) + 255.0 * arrow_a

        rows.extend((int(round(r)), int(round(g)), int(round(b)), int(round(bg_alpha * 255.0))))

def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

ihdr = struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0)
idat = zlib.compress(bytes(rows), 9)
png = b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
with open(out_path, "wb") as f:
    f.write(png)
`;
  await mkdir(path.dirname(targetPath), { recursive: true });
  execFileSync("python3", ["-c", pythonScript, targetPath], { stdio: "inherit" });
}

async function createCleanZip(sourceDir, outZipPath, relativeFiles) {
  await mkdir(path.dirname(outZipPath), { recursive: true });
  const py = `
import os, sys, zipfile
src_dir, out_zip = sys.argv[1], sys.argv[2]
files = sys.argv[3:]
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for rel in files:
        full = os.path.join(src_dir, rel)
        info = zipfile.ZipInfo(rel, date_time=(2026, 12, 8, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        with open(full, "rb") as fh:
            zf.writestr(info, fh.read())
`;
  execFileSync("python3", ["-c", py, sourceDir, outZipPath, ...relativeFiles], {
    stdio: "inherit",
  });
}

async function build() {
  const manifestRaw = await readFile(path.join(projectRoot, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw);
  const version = typeof manifest.version === "string" && manifest.version.trim() ? manifest.version.trim() : "0.0.0";
  const versionDefine = `--define:__CQO_VERSION__=${JSON.stringify(version)}`;

  // Stage everything in an isolated local temp directory so a failed build never leaves partial dist/ or broken ZIP
  const stagingRoot = await mkdtemp(path.join(os.tmpdir(), "cqo-build-"));
  const stagingDist = path.join(stagingRoot, "dist");
  const stagingZip = path.join(stagingRoot, "chat-quick-open.zip");

  try {
    await mkdir(path.join(stagingDist, "web"), { recursive: true });
    await mkdir(path.join(stagingDist, "backend"), { recursive: true });
    await mkdir(path.join(stagingDist, "assets"), { recursive: true });

    // 1. Bundle Desktop classic script (IIFE calling global `define`)
    runEsbuild([
      path.join(projectRoot, "src/desktop/entry.mjs"),
      "--bundle",
      "--format=iife",
      "--platform=browser",
      "--target=es2022",
      versionDefine,
      `--outfile=${path.join(stagingDist, "desktop.js")}`,
    ]);

    // Verify exact vm.Script syntax check used by CodexHost RendererDesktopExtensions
    const desktopJs = await readFile(path.join(stagingDist, "desktop.js"), "utf8");
    new Script(`({defineScript: (function (define) { "use strict";\n${desktopJs}\n})})`, {
      filename: "codexhost-extension://chat-quick-open/desktop.js",
    });

    // 2. Bundle Web ESM module
    runEsbuild([
      path.join(projectRoot, "src/web/entry.mjs"),
      "--bundle",
      "--format=esm",
      "--platform=browser",
      "--target=es2022",
      versionDefine,
      `--outfile=${path.join(stagingDist, "web/index.mjs")}`,
    ]);

    // 3. Bundle Node single-instance backend ESM module
    runEsbuild([
      path.join(projectRoot, "src/backend/index.mjs"),
      "--bundle",
      "--format=esm",
      "--platform=node",
      "--target=node22",
      "--external:node:*",
      versionDefine,
      `--outfile=${path.join(stagingDist, "backend/index.mjs")}`,
    ]);

    // 4. Emit Desktop & Web stylesheets with each surface's exact marker prefix
    const sharedCss = await readFile(path.join(projectRoot, "src/styles/shared.css"), "utf8");
    await writeFile(
      path.join(stagingDist, "desktop.css"),
      sharedCss.replaceAll("__ATTR_PREFIX__", "data-cx-chat-quick-open-"),
      "utf8",
    );
    await writeFile(
      path.join(stagingDist, "web/style.css"),
      sharedCss.replaceAll("__ATTR_PREFIX__", "data-cx-ext-chat-quick-open-"),
      "utf8",
    );

    // 5. Reuse existing source icon without mutating src unless missing or --regen-icon is passed
    const sourceIconPath = path.join(projectRoot, "assets/icon.png");
    const regenIcon = process.argv.includes("--regen-icon");
    const iconExists = await stat(sourceIconPath).catch(() => null);
    if (regenIcon || !iconExists) {
      await generateIconPng(sourceIconPath);
    }
    await cp(sourceIconPath, path.join(stagingDist, "assets/icon.png"));
    await cp(path.join(projectRoot, "manifest.json"), path.join(stagingDist, "manifest.json"));

    const screenshotPaths = Array.isArray(manifest.screenshots) ? manifest.screenshots : [];
    for (const relShot of screenshotPaths) {
      const srcShot = path.join(projectRoot, relShot);
      const dstShot = path.join(stagingDist, relShot);
      await mkdir(path.dirname(dstShot), { recursive: true });
      await cp(srcShot, dstShot);
    }

    // 6. Build clean reproducible .zip in staging first
    const packageFiles = [
      "manifest.json",
      "desktop.js",
      "desktop.css",
      "web/index.mjs",
      "web/style.css",
      "backend/index.mjs",
      "assets/icon.png",
      ...screenshotPaths,
    ];
    await createCleanZip(stagingDist, stagingZip, packageFiles);

    // 7. Atomically swap dist/ and ZIP into target paths only after every check succeeded
    const nextDist = path.join(projectRoot, `.dist.next.${process.pid}`);
    const prevDist = path.join(projectRoot, `.dist.prev.${process.pid}`);
    await rm(nextDist, { recursive: true, force: true });
    await rm(prevDist, { recursive: true, force: true });
    await cp(stagingDist, nextDist, { recursive: true });
    const hadDist = Boolean(await stat(distDir).catch(() => null));
    try {
      if (hadDist) await rename(distDir, prevDist);
      await rename(nextDist, distDir);
    } catch (err) {
      if (hadDist && !(await stat(distDir).catch(() => null))) {
        await rename(prevDist, distDir).catch(() => undefined);
      }
      throw err;
    } finally {
      await rm(prevDist, { recursive: true, force: true }).catch(() => undefined);
      await rm(nextDist, { recursive: true, force: true }).catch(() => undefined);
    }

    const defaultZipPath = path.join(releaseDir, `chat-quick-open-${version}.zip`);
    const targetZips = [defaultZipPath];
    if (process.env.OUTPUT_ZIP && path.resolve(process.env.OUTPUT_ZIP) !== defaultZipPath) {
      targetZips.push(path.resolve(process.env.OUTPUT_ZIP));
    }
    for (const outZip of targetZips) {
      await mkdir(path.dirname(outZip), { recursive: true });
      const tmpTargetZip = path.join(
        path.dirname(outZip),
        `.${path.basename(outZip)}.${process.pid}.tmp`,
      );
      try {
        await cp(stagingZip, tmpTargetZip);
        await rename(tmpTargetZip, outZip);
      } finally {
        await rm(tmpTargetZip, { force: true }).catch(() => undefined);
      }
    }

    console.log(`Built chat-quick-open v${version} successfully:`);
    console.log("  dist:", distDir);
    for (const outZip of targetZips) {
      console.log("  zip: ", outZip);
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

build().catch((error) => {
  console.error(error);
  process.exit(1);
});
