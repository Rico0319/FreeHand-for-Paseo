import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { createProvider } from "../server/provider.ts";

const read = (path) => readFile(new URL("../" + path, import.meta.url));

test("registry PNG and provider SVG are distinct, packaged icons", async () => {
  const manifest = JSON.parse(await read("paseo-plugin.json"));
  const pkg = JSON.parse(await read("package.json"));
  const provider = createProvider();
  assert.equal(manifest.description, pkg.description);
  for (const path of [manifest.icon, provider.icon]) {
    assert.ok(pkg.files.some((entry) => path.startsWith(entry) && entry.endsWith("/")), path);
  }
  assert.match(manifest.icon, /\.png$/);
  const png = await read(manifest.icon);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), png.readUInt32BE(20));
  assert.equal(findSvgIconProblem((await read(provider.icon)).toString()), null);
  assert.ok((await read("README.md")).toString().includes(manifest.icon));
});

// Paseo inlines one copy per tab and model row. A hidden copy can
// intercept document-wide gradient references from all subsequent copies.
test("provider logo keeps independent colors when multiple icons share a document", async () => {
  const svg = (await read(createProvider().icon)).toString();
  assert.doesNotMatch(svg, /\b(?:id|href)\s*=|url\s*\(|<(?:image|use|defs)\b/i);
  const colors = new Set([...svg.matchAll(/fill="(#[0-9a-f]{6})"/gi)].map((m) => m[1]));
  for (const color of ["#FF4A4A", "#FFC42E", "#22C3F3", "#3A78FF"]) {
    assert.ok(colors.has(color), `Missing FreeHand color ${color}`);
  }
});
