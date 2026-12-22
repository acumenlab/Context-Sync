// Per-browser build: generates dist/firefox and dist/chrome from the single
// dual-target source manifest, so the shipped Firefox artifact no longer
// depends on opaque AMO-side manifest stripping (service_worker removal).
// Usage: node scripts/build.mjs   (no dependencies)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = ["background.js", "content.js", "injectors", "popup", "icons", "LICENSE", "Readme.md"];

function buildVariant(name, transform) {
  const out = join(root, "dist", name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  transform(manifest);
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const f of FILES) {
    const src = join(root, f);
    if (existsSync(src)) cpSync(src, join(out, f), { recursive: true });
  }
  console.log(`built dist/${name}`);
}

buildVariant("firefox", (m) => {
  m.background = { scripts: ["background.js"] };
  // keep browser_specific_settings.gecko
});

buildVariant("chrome", (m) => {
  m.background = { service_worker: "background.js" };
  delete m.browser_specific_settings;
});
