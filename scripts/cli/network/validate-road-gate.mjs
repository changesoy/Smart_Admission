#!/usr/bin/env node
/**
 * validate-road-gate.mjs - 道路几何修改门禁
 *
 * 改路的人（或 AI）负责让以下三类问题不新出现，学区侧只承担只读告警：
 *   1. 端点落空：要素端点距其它要素几何超过 1m，路网在此断开
 *   2. 同名多段不连通：同一要素多个 part 的端点互不共点（超过 0.5m）
 *   3. 同坐标重复节点：两个 active 节点坐标相差不足 0.3m 却未合并
 *
 * 历史遗留问题登记在 data/road_gate_baseline.json，新出现的违规直接阻断。
 *
 * 用法：
 *   node scripts/cli/network/validate-road-gate.mjs
 *   node scripts/cli/network/validate-road-gate.mjs --update-baseline
 *   node scripts/cli/network/validate-road-gate.mjs --report reports/network/road-gate.json
 *
 * 退出码：0 通过；1 有新违规；2 参数或读取失败。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const FILES = {
  features: "data/boundary_features.v2.geojson",
  nodes: "data/network_nodes.json",
  baseline: "data/road_gate_baseline.json",
};

const TOLERANCE = {
  danglingM: 1,
  multipartGapM: 0.5,
  duplicateNodeM: 0.3,
};

const USAGE = `道路几何修改门禁

用法：
  node scripts/cli/network/validate-road-gate.mjs [--update-baseline] [--report <path>]

参数：
  --update-baseline   把当前违规写成基线（仅用于接纳历史遗留问题）
  --report <path>     输出 JSON 报告
  --help              打印本说明

退出码：0 通过；1 有新违规；2 参数或读取失败。`;

const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(ROOT, relative), "utf8"));

const partsOf = (feature) =>
  feature.geometry.type === "LineString" ? [feature.geometry.coordinates] : feature.geometry.coordinates;

const metersBetween = (a, b) => {
  const lat = (((a[1] + b[1]) / 2) * Math.PI) / 180;
  return Math.hypot((a[0] - b[0]) * 111320 * Math.cos(lat), (a[1] - b[1]) * 110540);
};

const segmentDistance = (point, from, to) => {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const lengthSquared = dx * dx + dy * dy;
  let ratio = lengthSquared === 0 ? 0 : ((point[0] - from[0]) * dx + (point[1] - from[1]) * dy) / lengthSquared;
  ratio = Math.max(0, Math.min(1, ratio));
  return metersBetween(point, [from[0] + ratio * dx, from[1] + ratio * dy]);
};

const round = (value, digits = 1) => Number(value.toFixed(digits));

function findDanglingEndpoints(features) {
  const violations = [];
  for (const feature of features) {
    const ownParts = partsOf(feature);
    ownParts.forEach((part, partIndex) => {
      // 闭合环首尾重合，没有真正意义上的端点，不参与端点落空检查
      if (metersBetween(part[0], part[part.length - 1]) <= TOLERANCE.multipartGapM) return;
      const ends = [
        { end: "start", point: part[0] },
        { end: "end", point: part[part.length - 1] },
      ];
      for (const { end, point } of ends) {
        let nearest = null;
        for (const other of features) {
          const otherParts = partsOf(other);
          const sameFeature = other.properties.featureId === feature.properties.featureId;
          otherParts.forEach((otherPart, otherPartIndex) => {
            if (sameFeature && otherPartIndex === partIndex) return;
            for (let index = 0; index < otherPart.length - 1; index += 1) {
              const distance = segmentDistance(point, otherPart[index], otherPart[index + 1]);
              if (!nearest || distance < nearest.distance) {
                nearest = { distance, name: other.properties.canonicalName };
              }
            }
          });
        }
        if (nearest && nearest.distance <= TOLERANCE.danglingM) continue;
        violations.push({
          key: `dangling:${feature.properties.featureId}:${partIndex}:${end}`,
          type: "端点落空",
          featureId: feature.properties.featureId,
          name: feature.properties.canonicalName,
          detail:
            nearest === null
              ? "路网中只有这一条线，端点无处相接"
              : `端点距最近要素 ${nearest.name} ${round(nearest.distance)}m`,
          coordinate: point.map((value) => Number(value.toFixed(7))),
        });
      }
    });
  }
  return violations;
}

function findDisconnectedParts(features) {
  const violations = [];
  for (const feature of features) {
    const parts = partsOf(feature);
    if (parts.length < 2) continue;
    const endpoints = parts.map((part) => [part[0], part[part.length - 1]]);
    const connected = parts.map(() => false);
    for (let i = 0; i < parts.length; i += 1) {
      for (let j = 0; j < parts.length; j += 1) {
        if (i === j) continue;
        const joined = endpoints[i].some((left) =>
          endpoints[j].some((right) => metersBetween(left, right) <= TOLERANCE.multipartGapM),
        );
        if (joined) connected[i] = true;
      }
    }
    if (connected.every(Boolean)) continue;
    let minimumGap = Number.POSITIVE_INFINITY;
    for (const left of endpoints[0]) {
      for (const right of endpoints[1]) {
        minimumGap = Math.min(minimumGap, metersBetween(left, right));
      }
    }
    violations.push({
      key: `multipart:${feature.properties.featureId}`,
      type: "同名多段不连通",
      featureId: feature.properties.featureId,
      name: feature.properties.canonicalName,
      detail: `${parts.length} 段线位互不共点，最近端点相距 ${round(minimumGap)}m`,
    });
  }
  return violations;
}

function findDuplicateNodes(featuresById, nodes) {
  const violations = [];
  const coordinates = nodes.map((node) => {
    const [placement] = node.placements;
    const feature = featuresById.get(placement.featureId);
    return partsOf(feature)[placement.partIndex][placement.vertexIndex];
  });
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const distance = metersBetween(coordinates[i], coordinates[j]);
      if (distance > TOLERANCE.duplicateNodeM) continue;
      const [first, second] = [nodes[i], nodes[j]].sort((left, right) => left.nodeId.localeCompare(right.nodeId));
      violations.push({
        key: `dupnode:${first.nodeId}:${second.nodeId}`,
        type: "同坐标重复节点",
        detail: `${first.nodeId}(${first.label}) 与 ${second.nodeId}(${second.label}) 相距 ${round(distance, 2)}m 未合并`,
        coordinate: coordinates[i].map((value) => Number(value.toFixed(7))),
      });
    }
  }
  return violations;
}

function parseArgs(argv) {
  const options = { updateBaseline: false, report: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === "--update-baseline") {
      options.updateBaseline = true;
    } else if (arg === "--report") {
      options.report = argv[index + 1];
      index += 1;
      if (!options.report) throw new Error("--report 需要路径");
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function main() {
  let options;
  let features;
  let nodes;
  try {
    options = parseArgs(process.argv.slice(2));
    features = readJson(FILES.features).features.filter((feature) => feature.properties.lifecycle === "active");
    nodes = readJson(FILES.nodes).nodes.filter((node) => node.lifecycle === "active");
  } catch (error) {
    console.error(`读取失败：${error.message}`);
    process.exit(2);
  }

  const featuresById = new Map(features.map((feature) => [feature.properties.featureId, feature]));
  const violations = [
    ...findDanglingEndpoints(features),
    ...findDisconnectedParts(features),
    ...findDuplicateNodes(featuresById, nodes),
  ];

  if (options.updateBaseline) {
    const baseline = {
      schemaVersion: 1,
      note: "道路门禁基线：历史遗留问题在此豁免，新增违规必须修复，不允许扩充本文件",
      violations: violations.map(({ key, type, detail }) => ({ key, type, detail })),
    };
    fs.writeFileSync(path.join(ROOT, FILES.baseline), `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
    console.log(`已写入基线：${violations.length} 条 → ${FILES.baseline}`);
    return;
  }

  let baselineKeys = new Set();
  try {
    const baseline = readJson(FILES.baseline);
    baselineKeys = new Set((baseline.violations ?? []).map((item) => item.key));
  } catch (error) {
    console.error(`缺少基线文件 ${FILES.baseline}：${error.message}`);
    console.error("历史遗留问题需要显式登记，请先运行 --update-baseline 并提交该文件。");
    process.exit(2);
  }

  const fresh = violations.filter((violation) => !baselineKeys.has(violation.key));
  const known = violations.filter((violation) => baselineKeys.has(violation.key));
  const currentKeys = new Set(violations.map((violation) => violation.key));
  const stale = [...baselineKeys].filter((key) => !currentKeys.has(key));

  if (options.report) {
    const report = { totals: { violations: violations.length, fresh: fresh.length, known: known.length }, fresh, known, stale };
    fs.writeFileSync(path.join(ROOT, options.report), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`报告：${options.report}`);
  }

  for (const violation of fresh) {
    console.error(`错误 [${violation.type}] ${violation.detail}`);
  }
  for (const violation of known) {
    console.log(`已知 [${violation.type}] ${violation.detail}`);
  }
  if (stale.length) {
    console.log(`基线中有 ${stale.length} 条已消失，可运行 --update-baseline 收敛（本次不计错）`);
  }

  if (fresh.length) {
    console.error(`道路门禁未通过：${fresh.length} 条新增违规，请修复或经人工裁定后登记基线。`);
    process.exit(1);
  }
  console.log(`道路门禁通过：${known.length} 条已知遗留，0 条新增。`);
}

main();
