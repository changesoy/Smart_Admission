#!/usr/bin/env node
/**
 * import-zone-draft.mjs - 把已通过校验的草稿导入正式 zone_specs.v2.json
 *
 * 契约：docs/planning/草稿字段冻结清单.md 第七节导入规则
 *
 * 只回写目标步骤的 edgeRefs：
 * - 不改步骤定义、不改 boundaryText、不分配新 ID；
 * - 只做文本级定点替换，保留原文件其余格式；
 * - 校验或几何检查失败时整体不落盘；
 * - 需要 --write 且 --confirm <draftId> 才允许写入。
 *
 * 退出码：0 成功（dry-run 亦为 0）；1 校验/几何错误；2 参数、读取、解析或写入失败。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildUsageIndex,
  diffRingMetrics,
  effectiveRingRefs,
  expandRefsToCoordinates,
  findSelfIntersections,
  ringMetrics,
} from "../../lib/draft-core.mjs";
import { isOverridableError, validateZoneDraft } from "../../lib/zone-draft-schema.mjs";
import { serializeJson } from "../../lib/network-generator-core.mjs";
import { addEntry, allocateIds } from "../../lib/id-registry.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const DEFAULTS = {
  zoneSpecs: "data/zone_specs.v2.json",
  registry: "data/id_registry.json",
  nodes: "data/network_nodes.json",
  edges: "data/network_edges.json",
  features: "data/boundary_features.v2.geojson",
  zonesGeojson: "data/zones.geojson",
};

const USAGE = `学区草稿导入

用法：
  node scripts/cli/zone/import-zone-draft.mjs <draft.json> [选项]

选项：
  --zone-specs <path>    正式学区，默认 ${DEFAULTS.zoneSpecs}
  --registry <path>      ID 注册表，默认 ${DEFAULTS.registry}（新增排除步骤时登记 ID）
  --nodes <path>         网络节点，默认 ${DEFAULTS.nodes}
  --edges <path>         网络边，默认 ${DEFAULTS.edges}
  --features <path>      边界要素几何，默认 ${DEFAULTS.features}
  --zones-geojson <path> 现有环几何，默认 ${DEFAULTS.zonesGeojson}（缺失时差异报告为空）
  --report <path>        差异报告输出
  --confirm <draftId>    --write 时必填，必须与草稿 draftId 完全一致
  --force                允许覆盖业务性错误后写入；断链、未闭合、结构错误不可覆盖
  --write                实际写入 zone_specs；缺省为 dry-run
  --help                 打印本说明

说明：草稿中 draftCreated=true 的「排除」步骤会在导入时新建到正式数据，
并从 id_registry 分配新的 zs_ / br_ 编号（dry-run 不推进计数器）。

退出码：0 成功；1 校验/几何错误；2 参数、读取、解析或写入失败。`;

class CliError extends Error {}

const resolve = (target) => (path.isAbsolute(target) ? target : path.join(ROOT, target));

const parseArgs = (argv) => {
  const options = {
    draft: null,
    ...DEFAULTS,
    report: null,
    confirm: null,
    write: false,
    force: false,
    help: false,
  };
  const valueFlags = new Map([
    ["--zone-specs", "zoneSpecs"],
    ["--registry", "registry"],
    ["--nodes", "nodes"],
    ["--edges", "edges"],
    ["--features", "features"],
    ["--zones-geojson", "zonesGeojson"],
    ["--report", "report"],
    ["--confirm", "confirm"],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--write") {
      options.write = true;
      continue;
    }
    if (arg === "--force") {
      options.force = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg.startsWith("-")) {
      const key = valueFlags.get(arg);
      if (!key) throw new CliError(`未知参数: ${arg}`);
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new CliError(`参数 ${arg} 缺少值`);
      options[key] = value;
      index += 1;
      continue;
    }
    if (options.draft) throw new CliError(`多余的参数: ${arg}`);
    options.draft = arg;
  }
  return options;
};

const readJson = (file, label, { optional = false } = {}) => {
  const target = resolve(file);
  if (!fs.existsSync(target)) {
    if (optional) return null;
    throw new CliError(`缺少${label}: ${file}`);
  }
  try {
    return JSON.parse(fs.readFileSync(target, "utf-8"));
  } catch (error) {
    throw new CliError(`无法解析${label} ${file}: ${error.message}`);
  }
};

/* ----------------------------- 定点文本替换 ----------------------------- */

const findStringEnd = (text, start) => {
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === '"') return index;
  }
  throw new CliError("JSON 字符串未闭合");
};

const findMatching = (text, start) => {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      index = findStringEnd(text, index);
      continue;
    }
    if (character === open) depth += 1;
    else if (character === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new CliError("JSON 结构未闭合");
};

const findZoneBlock = (text, zoneId) => {
  const pattern = /"zoneId"\s*:\s*"([^"]+)"/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match[1] !== zoneId) continue;
    const start = text.lastIndexOf("{", match.index);
    if (start < 0) break;
    return { start, end: findMatching(text, start) };
  }
  throw new CliError(`zone_specs 文本中找不到 zoneId=${zoneId}`);
};

const formatEdgeRefs = (refs, indent) => {
  if (refs.length === 0) return "[]";
  const lines = refs.map(
    (ref) =>
      `${indent}  { "edgeId": ${JSON.stringify(ref.edgeId)}, "direction": ${JSON.stringify(ref.direction)} }`,
  );
  return `[\n${lines.join(",\n")}\n${indent}]`;
};

const patchZoneSpecsText = (text, zoneId, stepRefs) => {
  const block = findZoneBlock(text, zoneId);
  const replacements = [];

  stepRefs.forEach((refs, stepId) => {
    const stepPattern = new RegExp(`"stepId"\\s*:\\s*"${stepId}"`, "g");
    stepPattern.lastIndex = block.start;
    const match = stepPattern.exec(text);
    if (!match || match.index > block.end) {
      throw new CliError(`zone_specs 文本中找不到步骤 ${stepId}`);
    }
    const stepStart = text.lastIndexOf("{", match.index);
    const stepEnd = findMatching(text, stepStart);
    const keyPattern = /"edgeRefs"\s*:/g;
    keyPattern.lastIndex = match.index;
    const key = keyPattern.exec(text);
    if (!key || key.index > stepEnd) {
      throw new CliError(`步骤 ${stepId} 缺少 edgeRefs 字段`);
    }
    let cursor = keyPattern.lastIndex;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    if (text[cursor] !== "[") throw new CliError(`步骤 ${stepId} 的 edgeRefs 不是数组`);
    const arrayEnd = findMatching(text, cursor);
    const lineStart = text.lastIndexOf("\n", key.index) + 1;
    const indent = (text.slice(lineStart, key.index).match(/^\s*/) ?? [""])[0];
    replacements.push({
      start: cursor,
      end: arrayEnd + 1,
      text: formatEdgeRefs(refs, indent),
    });
  });

  let patched = text;
  replacements
    .sort((left, right) => right.start - left.start)
    .forEach(({ start, end, text: replacement }) => {
      patched = `${patched.slice(0, start)}${replacement}${patched.slice(end)}`;
    });
  return patched;
};

/* --------------------------- 新增排除步骤插入 --------------------------- */

const buildFormalStepMap = (zoneSpec) => {
  const map = new Map();
  (zoneSpec?.rings ?? []).forEach((ring) =>
    (ring.steps ?? []).forEach((step) => map.set(step.stepId, step)),
  );
  return map;
};

/** 在 zone 块内按 role 定位环对象块 */
const findRingBlock = (text, zoneStart, zoneEnd, role) => {
  const pattern = /"role"\s*:\s*"([^"]+)"/g;
  pattern.lastIndex = zoneStart;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > zoneEnd) break;
    if (match[1] !== role) continue;
    const start = text.lastIndexOf("{", match.index);
    if (start < zoneStart) break;
    return { start, end: findMatching(text, start) };
  }
  throw new CliError(`zone_specs 文本中找不到 ${role} 环`);
};

/** 在给定块内定位 key 数组的 [ ] 位置 */
const findArrayInBlock = (text, key, searchStart, searchEnd) => {
  const pattern = new RegExp(`"${key}"\\s*:\\s*\\[`, "g");
  pattern.lastIndex = searchStart;
  const match = pattern.exec(text);
  if (!match || match.index > searchEnd) {
    throw new CliError(`zone_specs 文本中找不到 ${key} 数组`);
  }
  const open = text.indexOf("[", match.index);
  return { open, close: findMatching(text, open) };
};

const lineIndentAt = (text, index) => {
  const lineStart = text.lastIndexOf("\n", index) + 1;
  return (text.slice(lineStart, index).match(/^\s*/) ?? [""])[0];
};

/** 数组元素的缩进：取第一个元素所在行的缩进；空数组用 key 缩进 + 2 空格 */
const elementIndentFor = (text, open, close) => {
  const inner = text.slice(open + 1, close);
  const firstNonSpace = inner.search(/\S/);
  if (firstNonSpace < 0) return `${lineIndentAt(text, open)}  `;
  return lineIndentAt(text, open + 1 + firstNonSpace);
};

const indentBlock = (block, indent) =>
  block
    .split("\n")
    .map((line) => (line ? `${indent}${line}` : line))
    .join("\n");

/** 在数组末尾追加对象，保留原有格式与缩进 */
const appendItemsToArray = (text, open, close, itemObjects, elementIndent) => {
  const closeIndent = elementIndent.slice(2);
  const blocks = itemObjects.map((item) =>
    indentBlock(JSON.stringify(item, null, 2), elementIndent),
  );
  const items = blocks.join(",\n");
  const inner = text.slice(open + 1, close);
  const isEmpty = inner.trim().length === 0;
  const head = text.slice(0, close).replace(/\s+$/, "");
  const insertion = isEmpty
    ? `\n${items}\n${closeIndent}`
    : `,\n${items}\n${closeIndent}`;
  return `${head}${insertion}${text.slice(close)}`;
};

const buildNewExclusionStep = ({ stepId, rulingId, text, edgeRefs }) => ({
  stepId,
  side: "排除",
  text,
  sourceType: "boundaryRuling",
  rulingIds: [rulingId],
  edgeRefs: edgeRefs.map((ref) => ({
    edgeId: ref.edgeId,
    direction: ref.direction,
  })),
});

const buildNewExclusionRuling = ({ rulingId, text, draft }) => ({
  rulingId,
  edge: "排除",
  original: "原文未提及排除其他学区",
  adopted: text,
  geometryRefs: { featureIds: [], edgeIds: [] },
  reason: `${draft.createdBy} 于 ${draft.updatedAt} 在边界编辑器中新增排除区域，边界由人工点选边后闭合。`,
  decidedAt: draft.updatedAt,
  decider: draft.createdBy,
  lifecycle: "active",
  supersedes: [],
  supersededBy: [],
  createdAt: draft.updatedAt,
  retiredAt: null,
});

/** 把新建排除步骤插入 outer 环的 steps，并登记对应的 boundaryRulings */
const insertNewExclusionSteps = (text, zoneId, preparedSteps, draft) => {
  if (preparedSteps.length === 0) return text;

  const block = findZoneBlock(text, zoneId);
  const ring = findRingBlock(text, block.start, block.end, "outer");
  const stepsArray = findArrayInBlock(text, "steps", ring.start, ring.end);
  const stepsIndent = elementIndentFor(text, stepsArray.open, stepsArray.close);
  const stepObjects = preparedSteps.map((item) =>
    buildNewExclusionStep({
      stepId: item.stepId,
      rulingId: item.rulingId,
      text: item.text,
      edgeRefs: item.refs,
    }),
  );
  let next = appendItemsToArray(
    text,
    stepsArray.open,
    stepsArray.close,
    stepObjects,
    stepsIndent,
  );

  const blockAfter = findZoneBlock(next, zoneId);
  const rulingsArray = findArrayInBlock(
    next,
    "boundaryRulings",
    blockAfter.start,
    blockAfter.end,
  );
  const rulingsIndent = elementIndentFor(next, rulingsArray.open, rulingsArray.close);
  const rulingObjects = preparedSteps.map((item) =>
    buildNewExclusionRuling({ rulingId: item.rulingId, text: item.text, draft }),
  );
  next = appendItemsToArray(
    next,
    rulingsArray.open,
    rulingsArray.close,
    rulingObjects,
    rulingsIndent,
  );
  return next;
};

const verifyPatched = (original, patchedText, zoneId, stepRefs, preparedSteps, draft) => {
  const expected = JSON.parse(original);
  const zone = expected.zones.find((item) => item.zoneId === zoneId);
  if (!zone) throw new CliError(`原文中找不到学区 ${zoneId}`);
  zone.rings.forEach((ring) => {
    ring.steps.forEach((step) => {
      if (stepRefs.has(step.stepId)) {
        step.edgeRefs = stepRefs.get(step.stepId);
      }
    });
  });
  if (preparedSteps.length > 0) {
    const outer = zone.rings.find((ring) => ring.role === "outer");
    if (!outer) throw new CliError(`原文中找不到 ${zoneId} 的 outer 环`);
    preparedSteps.forEach((item) => {
      outer.steps.push(
        buildNewExclusionStep({
          stepId: item.stepId,
          rulingId: item.rulingId,
          text: item.text,
          edgeRefs: item.refs,
        }),
      );
      zone.boundaryRulings = [
        ...(zone.boundaryRulings ?? []),
        buildNewExclusionRuling({ rulingId: item.rulingId, text: item.text, draft }),
      ];
    });
  }
  let actual;
  try {
    actual = JSON.parse(patchedText);
  } catch (error) {
    throw new CliError(`定点替换后 JSON 无法解析: ${error.message}`);
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new CliError("定点替换结果与预期不一致，已放弃写入");
  }
};

const writeAtomic = (target, text) => {
  const temp = `${target}.${process.pid}.tmp`;
  const backup = `${target}.${process.pid}.bak`;
  const existed = fs.existsSync(target);
  try {
    fs.writeFileSync(temp, text, "utf-8");
    if (crypto.createHash("sha256").update(fs.readFileSync(temp)).digest("hex") !==
        crypto.createHash("sha256").update(text).digest("hex")) {
      throw new CliError("临时文件校验失败");
    }
    if (existed) fs.copyFileSync(target, backup);
    fs.renameSync(temp, target);
    if (existed) fs.rmSync(backup, { force: true });
  } catch (error) {
    fs.rmSync(temp, { force: true });
    if (existed && fs.existsSync(backup)) {
      fs.copyFileSync(backup, target);
      fs.rmSync(backup, { force: true });
    }
    throw error;
  }
};

/** 多文件原子写入：先全部写临时文件校验，再一起替换；任一失败整体回滚 */
const writeAtomicPair = (items) => {
  const staged = items.map((item) => ({
    ...item,
    temp: `${item.path}.${process.pid}.tmp`,
    backup: `${item.path}.${process.pid}.bak`,
    existed: fs.existsSync(item.path),
  }));
  try {
    staged.forEach((item) => {
      fs.writeFileSync(item.temp, item.text, "utf-8");
      if (
        crypto.createHash("sha256").update(fs.readFileSync(item.temp)).digest("hex") !==
        crypto.createHash("sha256").update(item.text).digest("hex")
      ) {
        throw new CliError(`临时文件校验失败: ${item.path}`);
      }
    });
    staged.forEach((item) => {
      if (item.existed) fs.copyFileSync(item.path, item.backup);
    });
    staged.forEach((item) => fs.renameSync(item.temp, item.path));
    staged.forEach((item) => fs.rmSync(item.backup, { force: true }));
  } catch (error) {
    staged.forEach((item) => fs.rmSync(item.temp, { force: true }));
    staged.forEach((item) => {
      if (item.existed && fs.existsSync(item.backup)) {
        fs.copyFileSync(item.backup, item.path);
        fs.rmSync(item.backup, { force: true });
      }
    });
    throw error;
  }
};

/* ------------------------------- 主流程 ------------------------------- */

const polygonOf = (feature) => {
  const geometry = feature?.geometry;
  if (!geometry) return null;
  if (geometry.type === "Polygon") return geometry.coordinates;
  return null;
};

const main = () => {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    process.exit(2);
  }
  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!options.draft) {
    console.error("缺少草稿文件路径");
    console.error(USAGE);
    process.exit(2);
  }

  let draft;
  let zoneSpecs;
  let zoneSpecsText;
  let registry;
  let nodesFile;
  let edgesFile;
  let zonesGeo;
  try {
    draft = readJson(options.draft, "草稿");
    zoneSpecsText = fs.readFileSync(resolve(options.zoneSpecs), "utf-8");
    zoneSpecs = JSON.parse(zoneSpecsText);
    registry = readJson(options.registry, "ID 注册表");
    nodesFile = readJson(options.nodes, "网络节点");
    edgesFile = readJson(options.edges, "网络边");
    zonesGeo = readJson(options.zonesGeojson, "现有环几何", { optional: true });
  } catch (error) {
    console.error(`失败：${error.message}`);
    process.exit(2);
  }

  const zones = Array.isArray(zoneSpecs?.zones) ? zoneSpecs.zones : [];
  const zoneSpec = zones.find((zone) => zone.zoneId === draft?.zoneId) ?? null;
  if (!zoneSpec) {
    console.error(`失败：zoneId ${JSON.stringify(draft?.zoneId)} 不在正式学区中`);
    process.exit(1);
  }

  const nodes = nodesFile?.nodes ?? [];
  const edges = edgesFile?.edges ?? [];
  const validation = validateZoneDraft(draft, { zoneSpec, nodes, edges });
  const errors = [...validation.errors];
  const warnings = [...validation.warnings];

  if (!Array.isArray(draft?.rings) || draft.rings.length === 0) {
    errors.push({ section: "import", message: "草稿没有可导入的环" });
  }
  if (draft.status !== "readyForReview") {
    errors.push({
      section: "import",
      message: `只有 readyForReview 的草稿允许导入，当前为 ${draft.status}`,
    });
  }
  if (options.write) {
    if (!options.confirm) {
      console.error("失败：--write 必须同时提供 --confirm <draftId>");
      process.exit(2);
    }
    if (options.confirm !== draft.draftId) {
      console.error(
        `失败：--confirm ${options.confirm} 与草稿 ${draft.draftId} 不一致，拒绝写入`,
      );
      process.exit(2);
    }
  }

  const features = readFeaturesForEdges(edges, options.features);
  const featureIndex = new Map(features.map((feature) => [feature.featureId, feature]));

  const geoZone = (zonesGeo?.features ?? []).find(
    (feature) => feature.properties?.zoneId === draft.zoneId,
  );
  const geoRings = polygonOf(geoZone) ?? [];

  const stepRefs = new Map();
  const newStepPlans = [];
  const sharedEdges = new Map();
  const usage = buildUsageIndex(zoneSpecs);
  const formalStepMap = buildFormalStepMap(zoneSpec);
  const geometryRings = [];

  (draft.rings ?? []).forEach((ring, ringIndex) => {
    const ringSteps = ring.steps ?? [];
    const stepById = new Map(ringSteps.map((step) => [step.stepId, step]));
    const refs = ringSteps.flatMap((step) =>
      (step.edgeRefs ?? []).map((ref) => ({ ...ref, stepId: step.stepId })),
    );
    refs.forEach((ref) => {
      if (!stepById.get(ref.stepId)?.draftCreated) {
        if (!stepRefs.has(ref.stepId)) stepRefs.set(ref.stepId, []);
        stepRefs.get(ref.stepId).push({ edgeId: ref.edgeId, direction: ref.direction });
      }
      const others = usage
        .get(ref.edgeId)
        ?.filter((entry) => entry.zoneId !== draft.zoneId) ?? [];
      if (others.length > 0) {
        const current = sharedEdges.get(ref.edgeId) ?? [];
        sharedEdges.set(ref.edgeId, [
          ...current,
          ...others.map((entry) => ({
            zoneId: entry.zoneId,
            ringRole: entry.ringRole,
            stepId: entry.stepId,
          })),
        ]);
      }
    });

    ringSteps.forEach((step) => {
      if (step.draftCreated) {
        newStepPlans.push({ ringIndex, step });
        return;
      }
      if (!stepRefs.has(step.stepId)) stepRefs.set(step.stepId, []);
    });

    const sideOf = (step) => step.side ?? formalStepMap.get(step.stepId)?.side ?? null;
    const exclusionStepIds = ringSteps
      .filter((step) => sideOf(step) === "排除")
      .map((step) => step.stepId);
    const skipStepIds = ringSteps
      .filter((step) => ["说明", "排除"].includes(sideOf(step)))
      .map((step) => step.stepId);
    const traversal = effectiveRingRefs(ring, edges, { skipStepIds, exclusionStepIds });
    if (!traversal.ok) {
      errors.push({
        section: "geometry",
        message: `${ring.role} 环无法派生：${traversal.reason}`,
      });
    }
    const partRefsList = traversal.ok ? (traversal.parts ?? [traversal.refs]) : [refs];
    const partCoordinates = partRefsList.map((partRefs) =>
      expandRefsToCoordinates(partRefs, edges, featureIndex),
    );
    const coordinates = partCoordinates[0];
    const holeCoordinates = traversal.ok
      ? (traversal.holes ?? []).map((holeRefs) =>
          expandRefsToCoordinates(holeRefs, edges, featureIndex),
        )
      : [];
    const metrics = ringMetrics(coordinates);
    const holeArea = holeCoordinates.reduce(
      (sum, hole) => sum + Math.abs(ringMetrics(hole).areaM2 ?? 0),
      0,
    );
    const partsArea = partCoordinates.reduce(
      (sum, item) => sum + Math.abs(ringMetrics(item).areaM2 ?? 0),
      0,
    );
    metrics.areaM2 = partsArea - holeArea;
    const selfIntersections = [];
    partCoordinates.forEach((part, index) => {
      findSelfIntersections(part).forEach((hit) => {
        selfIntersections.push({ ...hit, partIndex: index });
      });
    });
    holeCoordinates.forEach((hole, index) => {
      findSelfIntersections(hole).forEach((hit) => {
        selfIntersections.push({ ...hit, holeIndex: index });
      });
    });
    const isClosed = (item) =>
      item.length > 2 &&
      item[0][0] === item[item.length - 1][0] &&
      item[0][1] === item[item.length - 1][1];
    const closed = partCoordinates.every(isClosed);

    if (partCoordinates.some((item) => item.length < 3)) {
      errors.push({
        section: "geometry",
        message: `${ring.role} 环派生坐标不足 3 个点`,
      });
    }
    // 派生失败时坐标是按步骤顺序硬拼的，闭合/自交检查只会产生误导性报错
    if (traversal.ok && !closed) {
      errors.push({ section: "geometry", message: `${ring.role} 环派生坐标未闭合` });
    }
    if (traversal.ok && selfIntersections.length > 0) {
      errors.push({
        section: "geometry",
        message: `${ring.role} 环自交：${selfIntersections
          .map((hit) => `段 ${hit.segmentA} × 段 ${hit.segmentB}`)
          .join("、")}`,
      });
    }

    if (
      ring.role === "outer" &&
      partCoordinates.some((item) => ringMetrics(item).orientation === "cw")
    ) {
      warnings.push({ section: "geometry", message: "外环为顺时针，契约要求外环逆时针" });
    }
    if (ring.role === "hole" && metrics.orientation === "ccw") {
      warnings.push({ section: "geometry", message: "洞环为逆时针，契约要求洞环顺时针" });
    }

    const existingCoordinates =
      ring.role === "outer" ? geoRings[0] : geoRings[ringIndex];
    const existing = existingCoordinates ? ringMetrics(existingCoordinates) : null;
    geometryRings.push({
      role: ring.role,
      appliesToRingId: ring.appliesToRingId ?? null,
      stepCount: ring.steps.length,
      edgeRefCount: refs.length,
      closed,
      selfIntersections,
      metrics,
      existing,
      diff: existing ? diffRingMetrics(metrics, existing) : null,
    });

    ring.steps.forEach((step) => {
      const formal = (zoneSpec.rings ?? [])
        .flatMap((item) => item.steps ?? [])
        .find((item) => item.stepId === step.stepId);
      if (formal?.sourceType === "boundaryRuling" && (formal.rulingIds ?? []).length === 0) {
        warnings.push({
          section: "ruling",
          message: `步骤 ${step.stepId} 来源为 boundaryRuling 但没有 rulingIds`,
        });
      }
    });
  });

  // 为草稿中新建的排除步骤分配稳定 ID（dry-run 只在克隆注册表上分配，不落盘）
  const nextRegistry = JSON.parse(JSON.stringify(registry ?? {}));
  if (!nextRegistry.counters) nextRegistry.counters = {};
  ["zoneStep", "boundaryRuling"].forEach((key) => {
    if (!Number.isInteger(nextRegistry.counters[key])) nextRegistry.counters[key] = 0;
  });
  if (!Array.isArray(nextRegistry.entries)) nextRegistry.entries = [];
  const preparedNewSteps = newStepPlans.map(({ step }) => {
    const [stepId] = allocateIds(nextRegistry, "zoneStep", 1);
    const [rulingId] = allocateIds(nextRegistry, "boundaryRuling", 1);
    addEntry(nextRegistry, { id: stepId, entityType: "zoneStep", createdAt: draft.updatedAt });
    addEntry(nextRegistry, {
      id: rulingId,
      entityType: "boundaryRuling",
      createdAt: draft.updatedAt,
    });
    return {
      stepId,
      rulingId,
      text: step.text,
      refs: (step.edgeRefs ?? []).map((ref) => ({
        edgeId: ref.edgeId,
        direction: ref.direction,
      })),
    };
  });
  preparedNewSteps.forEach((item) => {
    if (item.refs.length === 0) {
      warnings.push({
        section: "import",
        message: `新建排除步骤 ${item.stepId} 未绑定任何边`,
      });
    }
  });

  const overridableErrors = errors.filter(isOverridableError);
  const hardErrors = errors.filter((error) => !isOverridableError(error));

  const report = {
    draftId: draft.draftId,
    zoneId: draft.zoneId,
    zoneName: zoneSpec.zoneName ?? null,
    status: draft.status,
    importedAt: draft.updatedAt,
    write: options.write,
    force: options.force,
    stepsUpdated: stepRefs.size,
    newSteps: preparedNewSteps.map((item) => ({
      stepId: item.stepId,
      rulingId: item.rulingId,
      edgeRefCount: item.refs.length,
    })),
    rings: geometryRings,
    sharedEdges: [...sharedEdges.entries()].map(([edgeId, usedBy]) => ({
      edgeId,
      usedBy,
    })),
    errors,
    hardErrors,
    overridableErrors,
    overriddenErrors: options.force ? overridableErrors : [],
    warnings,
  };

  const reportText = serializeJson(report);
  errors.forEach(({ section, message }) => console.error(`错误 [${section}] ${message}`));
  warnings.forEach(({ section, message }) => console.warn(`警告 [${section}] ${message}`));

  const failed =
    hardErrors.length > 0 || (overridableErrors.length > 0 && !options.force);
  if (failed) {
    console.log(reportText);
    console.error(
      `导入失败：${hardErrors.length} 个不可覆盖错误，${overridableErrors.length} 个可覆盖错误，未写入任何文件`,
    );
    if (hardErrors.length === 0 && overridableErrors.length > 0) {
      console.error("如需人工强制写入，请追加 --force 并配合 --confirm 再次执行");
    }
    if (options.report) {
      const target = resolve(options.report);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, reportText, "utf-8");
    }
    process.exit(1);
  }

  if (overridableErrors.length > 0) {
    console.warn(
      `已按 --force 覆盖 ${overridableErrors.length} 个业务性错误：${overridableErrors
        .map((error) => error.message)
        .join("；")}`,
    );
  }

  let patched;
  try {
    patched = patchZoneSpecsText(zoneSpecsText, draft.zoneId, stepRefs);
    if (preparedNewSteps.length > 0) {
      patched = insertNewExclusionSteps(patched, draft.zoneId, preparedNewSteps, draft);
    }
    verifyPatched(
      zoneSpecsText,
      patched,
      draft.zoneId,
      stepRefs,
      preparedNewSteps,
      draft,
    );
  } catch (error) {
    console.error(`失败：${error.message}`);
    process.exit(2);
  }

  if (!options.write) {
    console.log(reportText);
    console.error(
      `dry-run：将更新 ${stepRefs.size} 个步骤的 edgeRefs${
        preparedNewSteps.length > 0
          ? `，新增 ${preparedNewSteps.length} 个排除步骤`
          : ""
      }；未修改 ${options.zoneSpecs}${
        overridableErrors.length > 0
          ? `；已按 --force 忽略 ${overridableErrors.length} 个业务性错误`
          : ""
      }`,
    );
    if (options.report) {
      const target = resolve(options.report);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, reportText, "utf-8");
    }
    process.exit(0);
  }

  try {
    if (preparedNewSteps.length > 0) {
      writeAtomicPair([
        { path: resolve(options.zoneSpecs), text: patched },
        { path: resolve(options.registry), text: `${JSON.stringify(nextRegistry, null, 2)}\n` },
      ]);
    } else {
      writeAtomic(resolve(options.zoneSpecs), patched);
    }
    if (options.report) {
      const target = resolve(options.report);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, reportText, "utf-8");
    }
  } catch (error) {
    console.error(`写入失败，已尝试恢复：${error.message}`);
    process.exit(2);
  }

  console.log(reportText);
  console.error(
    `已导入 ${draft.draftId}：更新 ${stepRefs.size} 个步骤的 edgeRefs${
      preparedNewSteps.length > 0
        ? `，新增 ${preparedNewSteps.length} 个排除步骤（${preparedNewSteps
            .map((item) => item.stepId)
            .join("、")}）`
        : ""
    }；${options.zoneSpecs} 已原子替换${
      overridableErrors.length > 0
        ? `；已按 --force 忽略 ${overridableErrors.length} 个业务性错误`
        : ""
    }`,
  );
  process.exit(0);
};

/**
 * 从 network_edges 反查需要的要素几何。
 * 正式数据里 edges 只有 featureId，这里按需读取 boundary_features；
 * 由调用方传入的 nodesFile 不含几何，因此单独读取。
 */
const readFeaturesForEdges = (edges, featuresPath) => {
  const file = resolve(featuresPath);
  if (!fs.existsSync(file)) {
    return [];
  }
  const collection = JSON.parse(fs.readFileSync(file, "utf-8"));
  const needed = new Set(edges.map((edge) => edge.featureId));
  return (collection.features ?? [])
    .filter((feature) => needed.has(feature.properties?.featureId))
    .map((feature) => ({ featureId: feature.properties.featureId, ...feature }));
};

main();
