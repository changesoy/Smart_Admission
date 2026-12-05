#!/usr/bin/env node
/**
 * build-intersections.mjs - L0 交点图谱：道路两两求交 → 交点入库 → 路口顶点写进 roads.geojson
 *
 * 三类路口（口径见 docs/archive/planning/交点图谱构建脚本规划.md）：
 *   cross    两条线严格相交 → 交点插进两条线，成为共用顶点
 *   tee/end  一条（或两条）道路的端点落在另一条线 tol 之内 → 只在被贴合的那条线上插垂足，
 *            端点本身不动，节点坐标取两者中点（两侧顶点可能相差 ≤ tol）
 *   贯通缺口  两条"贯通线"擦肩而过（夹角 ≥ 35°）。最近距离 ≤ tol 视为取整噪声，
 *            按路口入库（只把垂足插成顶点，两端都不挪线）；≤ candidate 但 > tol 的
 *            只进报告：这是路网本身没接上，应在路网层修，不在本层拉线
 *
 * 幂等：插点复用已有顶点，连跑两次 roads.geojson 字节不变；
 *       交点文件用最终几何回填 s/vertex，因此第二次运行起完全稳定。
 *
 * 用法：
 *   node scripts/legacy/build-intersections.mjs                      # dry-run：只出报告
 *   node scripts/legacy/build-intersections.mjs --write              # 写 data/ 下两个文件
 *   node scripts/legacy/build-intersections.mjs --tol 3 --candidate 10
 *   node scripts/legacy/build-intersections.mjs --roads D:/x/roads.geojson --out D:/x/intersections.geojson --report D:/x/reports
 *
 * 参数：
 *   --roads    输入路网（默认 data/roads.geojson）
 *   --out      交点输出文件（默认 data/intersections.geojson）
 *   --report   报告目录（默认 reports/intersections）
 *   --tol / --candidate / --cluster
 *
 * --write 时插点写回 --roads 指向的文件（原地更新），交点写 --out；
 * 传入外部副本即等价于"在副本上试改"，不会碰项目内的 data/roads.geojson。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { buildNetwork } from "../lib/intersection-build.mjs";

export { buildNetwork };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CWD = process.cwd();

// ---------- CLI ----------
const isMain = () =>
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain()) {
  const argOf = (name, dflt) => {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? dflt : process.argv[i + 1];
  };

  const pathArg = (name, dflt) => {
    const raw = argOf(name, null);
    return raw === null ? dflt : path.resolve(CWD, raw);
  };

  const numOf = (name, dflt) => {
    const raw = argOf(name, null);
    if (raw === null) return dflt;
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      console.error(`❌ --${name} 需要数字，当前: ${raw}`);
      process.exit(1);
    }
    return n;
  };

  const ROADS = pathArg("roads", path.join(ROOT, "data/roads.geojson"));
  const OUT = pathArg("out", path.join(ROOT, "data/intersections.geojson"));
  const REPORT_DIR = pathArg(
    "report",
    path.join(ROOT, "reports/intersections"),
  );

  const WRITE = process.argv.includes("--write");
  const TOL = numOf("tol", 3);
  const CANDIDATE = numOf("candidate", 10);
  const CLUSTER_M = numOf("cluster", 1);

  const displayPath = (p) => {
    const rel = path.relative(ROOT, p);
    return rel.startsWith("..") ? p : rel;
  };

  const requireFile = (p, label) => {
    if (!fs.existsSync(p)) {
      console.error(`❌ ${label} 不存在: ${p}`);
      process.exit(1);
    }
  };

  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

  requireFile(ROADS, "路网文件");

  const roads = JSON.parse(
    fs.readFileSync(ROADS, "utf8").replace(/^\uFEFF/, ""),
  );
  const roadsSha = crypto
    .createHash("sha256")
    .update(fs.readFileSync(ROADS))
    .digest("hex");

  let built;
  try {
    built = buildNetwork(roads, {
      tol: TOL,
      candidate: CANDIDATE,
      clusterM: CLUSTER_M,
    });
  } catch (e) {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  }
  const { roads: outRoads, intersections, report } = built;
  report.source.file = displayPath(ROADS);
  report.source.sha256 = roadsSha;

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const reportPath = path.join(REPORT_DIR, `${today}.json`);
  const body = `${JSON.stringify(report, null, 2)}\n`;
  fs.writeFileSync(reportPath, body, "utf8");
  fs.writeFileSync(path.join(REPORT_DIR, "latest.json"), body, "utf8");

  if (WRITE) {
    const crlf = (obj) =>
      `${JSON.stringify(obj, null, 2)}\n`.replace(/\n/g, "\r\n");
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, crlf(intersections), "utf8");
    fs.writeFileSync(ROADS, crlf(outRoads), "utf8");
  }

  const t = report.totals;
  console.log(
    `[${WRITE ? "write" : "dry-run"}] 路网 ${displayPath(ROADS)} · 交点 ${displayPath(OUT)} · 报告 ${displayPath(REPORT_DIR)}`,
  );
  console.log(
    `[${WRITE ? "write" : "dry-run"}] 交点 ${t.nodes}（${JSON.stringify(t.kind)}，其中吸附 ${t.gapNodes}）`,
  );
  console.log(
    `路对 ${t.pairs}；有交点道路 ${t.roadsWithNode}/${t.roadsTotal}；贯通近失 ${t.nearMiss}；共线重叠 ${t.overlaps}；低置信 ${t.lowConfidence}`,
  );
  console.log(`报告 → ${displayPath(reportPath)}`);
  for (const g of report.nearMiss.slice(0, 10))
    console.log(`  近失 ${g.names.join("×")} ${g.gapM}m / ${g.angleDeg}°`);
  if (report.isolated.length)
    console.log(
      `无交点道路 ${report.isolated.length} 条：${report.isolated.join("、")}`,
    );
}
