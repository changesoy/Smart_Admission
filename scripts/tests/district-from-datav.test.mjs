import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "scripts/cli/data/district-from-datav.mjs");
const FIXTURE = path.join(
  ROOT,
  "scripts/fixtures/district-datav/370902-minimal.json",
);

const run = (args) =>
  spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });

test("district-from-datav：dry-run 不写文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "district-datav-"));
  const out = path.join(dir, "district.geojson");
  try {
    const result = run(["--input", FIXTURE, "--out", out]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /dry-run/);
    assert.equal(fs.existsSync(out), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("district-from-datav：--write 输出 WGS84 行政区界", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "district-datav-"));
  const out = path.join(dir, "district.geojson");
  try {
    const result = run(["--input", FIXTURE, "--out", out, "--write"]);
    assert.equal(result.status, 0, result.stderr);

    const data = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(data.type, "FeatureCollection");
    const [feature] = data.features;
    assert.equal(feature.properties.adcode, "370902");
    assert.equal(feature.properties.dataStatus, "datav");

    const input = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
    assert.notDeepEqual(
      feature.geometry.coordinates,
      input.features[0].geometry.coordinates,
    );
    const [[[lng, lat]]] = feature.geometry.coordinates;
    assert.equal(lng, Number(lng.toFixed(7)));
    assert.equal(lat, Number(lat.toFixed(7)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("district-from-datav：--help 返回 0", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /用法/);
});
