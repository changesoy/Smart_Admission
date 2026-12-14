/**
 * intersection-build.mjs - 交点图谱纯计算核心（无文件 I/O）
 *
 * 从 legacy/build-intersections.mjs 抽出的 buildNetwork：道路两两求交、
 * 端点吸附、贯通缺口判定、节点聚类与插点回填。正式拓扑流水线与旧 CLI
 * 共用本模块，避免 lib 反向依赖 legacy 入口。
 */

import {
  closestPointOnSegment,
  clusterByRadius,
  createSegmentIndex,
  cumulativeDistances,
  insertPointsIntoLine,
  makeProjector,
  partsOf,
  segmentRelation,
} from "./intersect-core.mjs";

const LINE_TYPES = new Set(["LineString", "MultiLineString"]);
const GRID_M = 100;
const MIN_ANGLE_DEG = 35; // 贯通近失要判定为"本该横穿"，否则按平行伴随忽略

const round7 = (v) => Number(v.toFixed(7));

/**
 * 从路网算交点并在内存里把插点写回路网（不落盘）
 * @param roadsGeoJson 路网 FeatureCollection（会被就地更新几何）
 * @param opts.tol 吸附容差（米）
 * @param opts.candidate 贯通近失候选半径（米）
 * @param opts.clusterM 节点聚类半径（米）
 * @returns {{roads:object, intersections:object, report:object}}
 *   report.source.file / sha256 由调用方回填，核心函数不碰文件系统
 */
export function buildNetwork(
  roadsGeoJson,
  { tol = 3, candidate = 10, clusterM = 1, generatedAt = null } = {},
) {
  const roads = roadsGeoJson;
  const TOL = tol;
  const CANDIDATE = candidate;
  const CLUSTER_M = clusterM;

  // idx 保留原始下标：写回 roads.features 时，过滤掉的要素不影响映射
  const features = roads.features
    .map((f, idx) => ({
      idx,
      roadId: f.properties.roadId,
      name: f.properties.name,
      dataStatus: f.properties.dataStatus,
      parts: f.geometry && LINE_TYPES.has(f.geometry.type) ? partsOf(f) : null,
    }))
    .filter((f) => f.parts && f.parts.length && f.parts[0].length >= 2);

  const featureByOrigIdx = new Map(features.map((f) => [f.idx, f]));

  if (!features.length) {
    throw new Error(
      "路网文件里没有可用的线要素（LineString / MultiLineString）",
    );
  }

  const lat0 =
    features.reduce((s, f) => s + f.parts[0][0][1], 0) / features.length;
  const proj = makeProjector(lat0);
  const distXY = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  // ---------- 线段索引 ----------
  const entries = [];
  for (const f of features) {
    f.parts.forEach((line, part) => {
      const cum = cumulativeDistances(line);
      for (let i = 0; i < line.length - 1; i += 1) {
        entries.push({
          roadIdx: f.idx,
          roadId: f.roadId,
          part,
          segIndex: i,
          aXY: proj.toXY(line[i]),
          bXY: proj.toXY(line[i + 1]),
          s0: cum[i],
        });
      }
    });
  }

  const { segs, buckets, cellsNear } = createSegmentIndex(entries, {
    gridM: GRID_M,
    projector: proj,
  });

  // ---------- 1) 严格相交 ----------
  const seenPair = new Set();
  const rawNodes = []; // {type, coord, gapM, members:[{roadIdx,part,segIndex,t,coord,vertex|null}]}
  const overlaps = [];

  for (const bucket of buckets) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const s = bucket[i];
        const t = bucket[j];
        if (s.roadIdx === t.roadIdx) continue;
        const key = `${s.roadId}|${t.roadId}|${s.part}:${s.segIndex}|${t.part}:${t.segIndex}`;
        if (seenPair.has(key)) continue;
        seenPair.add(key);
        const rel = segmentRelation(s.aXY, s.bXY, t.aXY, t.bXY);
        if (rel?.kind === "collinear") {
          const lenM = distXY(s.aXY, s.bXY);
          const overlapM = Math.max(0, (rel.tA1 - rel.tA0) * lenM);
          if (overlapM > 5) {
            overlaps.push({
              roads: [s.roadId, t.roadId],
              names: [
                featureByOrigIdx.get(s.roadIdx).name,
                featureByOrigIdx.get(t.roadIdx).name,
              ],
              overlapM: Number(overlapM.toFixed(2)),
              from: proj
                .toLonLat([
                  s.aXY[0] + rel.tA0 * (s.bXY[0] - s.aXY[0]),
                  s.aXY[1] + rel.tA0 * (s.bXY[1] - s.aXY[1]),
                ])
                .map(round7),
              to: proj
                .toLonLat([
                  s.aXY[0] + rel.tA1 * (s.bXY[0] - s.aXY[0]),
                  s.aXY[1] + rel.tA1 * (s.bXY[1] - s.aXY[1]),
                ])
                .map(round7),
            });
          }
          continue;
        }
        if (rel?.kind !== "cross") continue;
        const coord = proj.toLonLat(rel.point).map(round7);
        rawNodes.push({
          type: "cross",
          gapM: 0,
          coord,
          members: [
            {
              roadIdx: s.roadIdx,
              part: s.part,
              segIndex: s.segIndex,
              t: rel.tA,
              coord,
              vertex: null,
            },
            {
              roadIdx: t.roadIdx,
              part: t.part,
              segIndex: t.segIndex,
              t: rel.tB,
              coord,
              vertex: null,
            },
          ],
        });
      }
    }
  }

  // ---------- 1b) 同一要素自交审计（只报告，不建节点） ----------
  // 同一要素内的几何相交是否允许换支属于业务裁定，生成器不自动连通。
  const selfIntersections = [];
  const seenSelf = new Set();
  const overlapTouchKeys = new Set();
  const atEndpointT = (t) => t <= 1e-9 || t >= 1 - 1e-9;
  for (const bucket of buckets) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const s = bucket[i];
        const t = bucket[j];
        if (s.roadIdx !== t.roadIdx) continue;
        const samePart = s.part === t.part;
        let adjacent = samePart && Math.abs(s.segIndex - t.segIndex) <= 1;
        if (samePart) {
          const line = featureByOrigIdx.get(s.roadIdx).parts[s.part];
          const lastSegment = line.length - 2;
          const closed =
            line.length > 2 &&
            round7(line[0][0]) === round7(line[line.length - 1][0]) &&
            round7(line[0][1]) === round7(line[line.length - 1][1]);
          adjacent ||=
            closed &&
            ((s.segIndex === 0 && t.segIndex === lastSegment) ||
              (t.segIndex === 0 && s.segIndex === lastSegment));
        }
        const rel = segmentRelation(s.aXY, s.bXY, t.aXY, t.bXY);
        if (rel?.kind === "collinear") {
          const lengthM = distXY(s.aXY, s.bXY);
          const overlapM = Math.max(0, (rel.tA1 - rel.tA0) * lengthM);
          if (overlapM <= 0.01) continue;
          [rel.tA0, rel.tA1].forEach((position) => {
            const endpoint = proj
              .toLonLat([
                s.aXY[0] + position * (s.bXY[0] - s.aXY[0]),
                s.aXY[1] + position * (s.bXY[1] - s.aXY[1]),
              ])
              .map(round7);
            overlapTouchKeys.add(`${s.roadIdx}|${endpoint[0]}|${endpoint[1]}`);
          });
          const middle = (rel.tA0 + rel.tA1) / 2;
          const coordinate = proj
            .toLonLat([
              s.aXY[0] + middle * (s.bXY[0] - s.aXY[0]),
              s.aXY[1] + middle * (s.bXY[1] - s.aXY[1]),
            ])
            .map(round7);
          const key = `${s.roadIdx}|${coordinate[0]}|${coordinate[1]}|overlap`;
          if (seenSelf.has(key)) continue;
          seenSelf.add(key);
          selfIntersections.push({
            featureId: s.roadId,
            featureName: featureByOrigIdx.get(s.roadIdx).name,
            samePart,
            kind: adjacent ? "backtrack" : "overlap",
            coordinate,
            overlapM: Number(overlapM.toFixed(2)),
          });
          continue;
        }
        if (adjacent) continue;
        if (rel?.kind !== "cross") continue;
        const kind =
          atEndpointT(rel.tA) && atEndpointT(rel.tB) ? "touch" : "cross";
        if (!samePart && kind === "touch") continue;
        const coordinate = proj.toLonLat(rel.point).map(round7);
        // 同一要素同一点只保留一条审计，避免多个线段对重复记账
        const key = `${s.roadIdx}|${coordinate[0]}|${coordinate[1]}|${kind}`;
        if (seenSelf.has(key)) continue;
        seenSelf.add(key);
        selfIntersections.push({
          featureId: s.roadId,
          featureName: featureByOrigIdx.get(s.roadIdx).name,
          samePart,
          kind,
          coordinate,
        });
      }
    }
  }
  for (let index = selfIntersections.length - 1; index >= 0; index -= 1) {
    const audit = selfIntersections[index];
    if (audit.kind !== "touch") continue;
    const feature = features.find((item) => item.roadId === audit.featureId);
    const key = `${feature?.idx}|${audit.coordinate[0]}|${audit.coordinate[1]}`;
    if (overlapTouchKeys.has(key)) selfIntersections.splice(index, 1);
  }

  // ---------- 2) 端点吸附（tee / end） ----------
  // 只有"某条路的端点"才可能吸附；中间顶点贴着另一条线属于平行伴随，不产生路口。
  const endpointSnaps = [];
  for (const f of features) {
    f.parts.forEach((line, part) => {
      const ends = line.length > 1 ? [0, line.length - 1] : [0];
      for (const v of ends) {
        const pLL = line[v];
        const pXY = proj.toXY(pLL);
        const perRoad = new Map();
        for (const s of cellsNear(pXY, CANDIDATE)) {
          if (s.roadIdx === f.idx) continue;
          const near = closestPointOnSegment(pXY, s.aXY, s.bXY);
          if (near.dist > CANDIDATE) continue;
          const prev = perRoad.get(s.roadIdx);
          if (prev && prev.near.dist <= near.dist) continue;
          perRoad.set(s.roadIdx, { s, near });
        }
        if (!perRoad.size) continue;
        // 同一端点只吸附到最近的要素，避免多条近邻线生成不同坐标的吸附节点互相覆盖端点
        const minimumGap = Math.min(...[...perRoad.values()].map((item) => item.near.dist));
        for (const [otherRoadIdx, { s, near }] of perRoad) {
          if (near.dist > minimumGap + 0.01) continue;
          const footXY = near.foot;
          const footLL = proj.toLonLat(footXY).map(round7);
          // 节点坐标取"端点 + 已取整垂足"的中点：垂足取整后即成为该路顶点，
          // 第二次运行读到的仍是同一个值，节点坐标因此稳定
          const footXYr = proj.toXY(footLL);
          const midXY = [(pXY[0] + footXYr[0]) / 2, (pXY[1] + footXYr[1]) / 2];
          const members = [
            {
              roadIdx: f.idx,
              part,
              segIndex: Math.max(0, Math.min(v, line.length - 2)),
              t: v === 0 ? 0 : 1,
              coord: pLL,
              vertex: v,
            },
            {
              roadIdx: otherRoadIdx,
              part: s.part,
              segIndex: s.segIndex,
              t: near.t,
              coord: footLL,
              vertex: null,
            },
          ];
          const nodeCoord = proj.toLonLat(midXY).map(round7);
          endpointSnaps.push({
            fromRoadId: f.roadId,
            fromName: f.name,
            toRoadId: featureByOrigIdx.get(otherRoadIdx).roadId,
            toName: featureByOrigIdx.get(otherRoadIdx).name,
            gapM: Number(near.dist.toFixed(2)),
            coordinate: nodeCoord,
            part,
            vertex: v,
            toPart: s.part,
            fromAngle: Math.atan2(
              proj.toXY(line[Math.min(v + 1, line.length - 1)])[1] -
                proj.toXY(line[Math.max(v - 1, 0)])[1],
              proj.toXY(line[Math.min(v + 1, line.length - 1)])[0] -
                proj.toXY(line[Math.max(v - 1, 0)])[0],
            ),
            toAngle: Math.atan2(
              s.bXY[1] - s.aXY[1],
              s.bXY[0] - s.aXY[0],
            ),
          });
          rawNodes.push({
            type: "endpoint",
            gapM: Number(near.dist.toFixed(2)),
            coord: nodeCoord,
            members,
          });
        }
      }
    });
  }

  // ---------- 3) 贯通缺口：≤tol 入库为路口，>tol 只进报告 ----------
  // 两条贯通线擦肩而过（夹角 ≥ MIN_ANGLE_DEG）。缺口 ≤ tol 属于取整/拟合噪声，
  // 按路口入库：只把"投影侧"的垂足插成顶点，另一侧本来就是顶点，两端都不挪线；
  // 缺口 > tol 说明路网本身没接上，只在报告里提示，不在本层拉线。
  const throughGaps = [];
  for (const bucket of buckets) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const s = bucket[i];
        const t = bucket[j];
        if (s.roadIdx === t.roadIdx) continue;
        if (segmentRelation(s.aXY, s.bXY, t.aXY, t.bXY)) continue;
        const lineS = featureByOrigIdx.get(s.roadIdx).parts[s.part];
        const lineT = featureByOrigIdx.get(t.roadIdx).parts[t.part];
        // 二维下两条不相交线段的最近点必有一端落在某条线段的端点，
        // 对四个端点各做一次投影取最小，即精确最近对
        const cands = [
          { fixedRoad: "s", fixedIdx: s.segIndex, fixedLL: lineS[s.segIndex] },
          {
            fixedRoad: "s",
            fixedIdx: s.segIndex + 1,
            fixedLL: lineS[s.segIndex + 1],
          },
          { fixedRoad: "t", fixedIdx: t.segIndex, fixedLL: lineT[t.segIndex] },
          {
            fixedRoad: "t",
            fixedIdx: t.segIndex + 1,
            fixedLL: lineT[t.segIndex + 1],
          },
        ];
        let best = null;
        for (const c of cands) {
          const other = c.fixedRoad === "s" ? t : s;
          const pr = closestPointOnSegment(
            proj.toXY(c.fixedLL),
            other.aXY,
            other.bXY,
          );
          if (!best || pr.dist < best.hit.dist) best = { ...c, other, hit: pr };
        }
        if (best.hit.dist > CANDIDATE) continue;
        const angS = Math.atan2(s.bXY[1] - s.aXY[1], s.bXY[0] - s.aXY[0]);
        const angT = Math.atan2(t.bXY[1] - t.aXY[1], t.bXY[0] - t.aXY[0]);
        let diff = (Math.abs(angS - angT) * 180) / Math.PI;
        if (diff > 90) diff = 180 - diff;
        if (diff < MIN_ANGLE_DEG) continue;

        if (best.hit.dist > TOL) {
          throughGaps.push({
            roads: [s.roadId, t.roadId],
            names: [
              featureByOrigIdx.get(s.roadIdx).name,
              featureByOrigIdx.get(t.roadIdx).name,
            ],
            gapM: Number(best.hit.dist.toFixed(2)),
            angleDeg: Number(diff.toFixed(1)),
            coord: proj.toLonLat(best.hit.foot).map(round7),
            from: best.fixedLL.map(round7),
            to: proj.toLonLat(best.hit.foot).map(round7),
          });
          continue;
        }
        // 缺口入 tol：垂足取整后插成顶点，节点坐标取"既有顶点 + 已取整垂足"的中点，
        // 与端点吸附同一套稳定化口径，保证二次运行坐标不漂
        const footLL = proj.toLonLat(best.hit.foot).map(round7);
        const footXYr = proj.toXY(footLL);
        const fixedXY = proj.toXY(best.fixedLL);
        const midXY = [
          (fixedXY[0] + footXYr[0]) / 2,
          (fixedXY[1] + footXYr[1]) / 2,
        ];
        const otherPart = best.other.part;
        const otherSeg = best.other.segIndex;
        const nodeCoord = proj.toLonLat(midXY).map(round7);
        // 同一路对在 tol 内已经有严格相交/端点吸附节点时，这个贯通缺口就是它的重复检测，
        // 不再另立节点（否则同一处路口会出现两个相距 1–3 m 的点）
        const dup = rawNodes.some((n) => {
          const ids = new Set(n.members.map((m) => m.roadIdx));
          return (
            ids.has(s.roadIdx) &&
            ids.has(t.roadIdx) &&
            distXY(proj.toXY(n.coord), proj.toXY(nodeCoord)) <= TOL
          );
        });
        if (dup) continue;
        rawNodes.push({
          type: "through",
          gapM: Number(best.hit.dist.toFixed(2)),
          coord: nodeCoord,
          members: [
            {
              roadIdx: best.fixedRoad === "s" ? s.roadIdx : t.roadIdx,
              part: best.fixedRoad === "s" ? s.part : t.part,
              // 内部顶点既可算作前一段的终点，也可算作后一段的起点，统一取前一段
              segIndex: Math.max(0, best.fixedIdx - 1),
              t: best.fixedIdx === 0 ? 0 : 1,
              coord: best.fixedLL,
              vertex: best.fixedIdx,
            },
            {
              roadIdx: best.fixedRoad === "s" ? t.roadIdx : s.roadIdx,
              part: otherPart,
              segIndex: otherSeg,
              t: best.hit.t,
              coord: footLL,
              vertex: null,
            },
          ],
        });
      }
    }
  }
  // 同一路对的多条线段近失只保留最近一条
  const nearMiss = new Map();
  for (const g of throughGaps.sort((a, b) => a.gapM - b.gapM)) {
    const k = [...g.roads].sort().join("|");
    if (!nearMiss.has(k)) nearMiss.set(k, g);
  }

  // ---------- 聚类 + 只留 tol 内的节点 ----------
  const groups = clusterByRadius(rawNodes, CLUSTER_M, proj);
  const nodes = [];
  for (const idxs of groups) {
    const items = idxs.map((k) => rawNodes[k]);
    const gapM = Math.min(...items.map((it) => it.gapM));
    if (gapM > TOL) continue;
    // 同一要素的不同 part 是不同几何分支，去重键必须包含 part
    const members = [];
    for (const it of items) {
      for (const m of it.members) {
        if (!members.some((x) => x.roadIdx === m.roadIdx && x.part === m.part)) {
          members.push({ ...m });
        }
      }
    }
    // 同一簇里多种来源时按可信度取坐标：严格相交 > 端点吸附 > 贯通缺口
    const rank = { cross: 0, endpoint: 1, through: 2 };
    const type = items.reduce(
      (m, it) => (rank[it.type] < rank[m] ? it.type : m),
      items[0].type,
    );
    const { coord } = items.find((it) => it.type === type);
    nodes.push({ type, gapM, coord, members });
  }

  // ---------- 插点（只插各条线自己的点，端点不动） ----------
  const inserts = new Map(); // roadIdx -> Map(part -> [{segIndex,t,coord}])
  for (const n of nodes) {
    for (const m of n.members) {
      if (!inserts.has(m.roadIdx)) inserts.set(m.roadIdx, new Map());
      const byPart = inserts.get(m.roadIdx);
      if (!byPart.has(m.part)) byPart.set(m.part, []);
      byPart.get(m.part).push({ segIndex: m.segIndex, t: m.t, coord: m.coord });
    }
  }

  const newLines = new Map();
  for (const f of features) {
    const byPart = inserts.get(f.idx);
    newLines.set(
      f.idx,
      f.parts.map((line, part) => {
        const ins = byPart?.get(part);
        return ins?.length ? insertPointsIntoLine(line, ins).line : line;
      }),
    );
  }

  // 交点坐标回填到路网几何（内存中完成，写盘由调用方决定）
  roads.features.forEach((f, idx) => {
    const parts = newLines.get(idx);
    if (!parts) return; // 非线要素 / 过短要素不参与，原样保留
    f.geometry =
      f.geometry.type === "MultiLineString"
        ? { type: "MultiLineString", coordinates: parts }
        : { type: "LineString", coordinates: parts[0] };
  });

  // ---------- 回填 s / vertex / kind ----------
  // 只在成员自己所属的 part 内定位，避免多 part 要素被错误定位到另一条分支
  const locateInPart = (roadIdx, partIndex, coord) => {
    const line = newLines.get(roadIdx)?.[partIndex];
    if (!line) return null;
    const xy = proj.toXY(coord);
    const cum = cumulativeDistances(line);
    let best = null;
    for (let i = 0; i < line.length; i += 1) {
      const d = distXY(proj.toXY(line[i]), xy);
      if (!best || d < best.d) {
        best = { d, part: partIndex, vertex: i, s: cum[i], len: line.length - 1 };
      }
    }
    return best;
  };

  const built = nodes.map((n) => {
    const seenMembers = new Set();
    const placements = [];
    n.members.forEach((m) => {
      const memberKey = `${m.roadIdx}|${m.part}`;
      if (seenMembers.has(memberKey)) return;
      seenMembers.add(memberKey);
      const f = featureByOrigIdx.get(m.roadIdx);
      const loc = locateInPart(m.roadIdx, m.part, n.coord);
      if (!loc) return;
      placements.push({
        roadId: f.roadId,
        name: f.name,
        part: loc.part,
        vertex: loc.vertex,
        s: Number(loc.s.toFixed(2)),
        vertexGapM: Number(loc.d.toFixed(2)),
        confidence: f.dataStatus === "estimated" ? "low" : "high",
        _loc: loc,
      });
    });
    const sorted = [...placements].sort((a, b) =>
      a.roadId < b.roadId ? -1 : a.roadId > b.roadId ? 1 : a.part - b.part,
    );
    const roadCount = new Set(sorted.map((p) => p.roadId)).size;
    const interiorRoads = new Set(
      sorted
        .filter((p) => p._loc.vertex !== 0 && p._loc.vertex !== p._loc.len)
        .map((p) => p.roadId),
    ).size;
    const kind =
      roadCount > 2
        ? "multi"
        : interiorRoads === 2
          ? "cross"
          : interiorRoads === 1
            ? "tee"
            : "end";
    return {
      coord: n.coord,
      gapM: n.gapM,
      kind,
      anchorS: sorted[0].s,
      key: sorted.map((p) => p.roadId).join("_"),
      label: sorted.map((p) => p.name).join("×"),
      roads: sorted.map((p) => ({
        roadId: p.roadId,
        name: p.name,
        part: p.part,
        vertex: p.vertex,
        s: p.s,
        vertexGapM: p.vertexGapM,
        confidence: p.confidence,
      })),
    };
  });

  const counter = new Map();
  const ordered = built
    .sort(
      (a, b) =>
        a.anchorS - b.anchorS ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
        a.coord[0] - b.coord[0] ||
        a.coord[1] - b.coord[1],
    )
    .map((item) => {
      const c = (counter.get(item.key) ?? 0) + 1;
      counter.set(item.key, c);
      return { ...item, id: `ix_${item.key}_${c}` };
    });

  const intersections = {
    type: "FeatureCollection",
    params: { tolM: TOL, candidateM: CANDIDATE, clusterM: CLUSTER_M },
    features: ordered.map((it) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: it.coord },
      properties: {
        id: it.id,
        label: it.label,
        kind: it.kind,
        confidence: it.roads.some((r) => r.confidence === "low")
          ? "low"
          : "high",
        roads: it.roads,
      },
    })),
  };

  // ---------- 报告 ----------
  const perPair = {};
  for (const it of ordered) perPair[it.label] = (perPair[it.label] ?? 0) + 1;
  const withNode = new Set(
    ordered.flatMap((it) => it.roads.map((r) => r.roadId)),
  );
  const isolated = features
    .filter((f) => !withNode.has(f.roadId))
    .map((f) => f.name);

  // ---------- 平行边界带归一审计 ----------
  // 两个要素的端点互相吸附，会把紧邻的平行参照物（如河流与河畔道路）收敛为
  // 同一条边界骨架。结果符合学区无缝划分的业务目标，但必须可追溯。
  const snapDirections = new Map();
  endpointSnaps
    .filter((snap) => snap.gapM <= TOL)
    .forEach((snap) => {
      const key = `${snap.fromRoadId}>${snap.toRoadId}`;
      if (!snapDirections.has(key)) snapDirections.set(key, []);
      snapDirections.get(key).push(snap);
    });
  const parallelBoundaryMerges = [];
  const seenPairs = new Set();
  const isParallelSnap = (snap) => {
    let difference = (Math.abs(snap.fromAngle - snap.toAngle) * 180) / Math.PI;
    if (difference > 90) difference = 180 - difference;
    return difference < MIN_ANGLE_DEG;
  };
  endpointSnaps.forEach((snap) => {
    const pairKey = [snap.fromRoadId, snap.toRoadId].sort().join("|");
    if (seenPairs.has(pairKey)) return;
    const forward = snapDirections.get(`${snap.fromRoadId}>${snap.toRoadId}`) ?? [];
    const backward = snapDirections.get(`${snap.toRoadId}>${snap.fromRoadId}`) ?? [];
    if (forward.length === 0 || backward.length === 0) return;
    if (![...forward, ...backward].some(isParallelSnap)) return;
    seenPairs.add(pairKey);
    const snaps = [...forward, ...backward];
    parallelBoundaryMerges.push({
      featureIds: [snap.fromRoadId, snap.toRoadId].sort(),
      featureNames: [snap.fromName, snap.toName],
      maxGapM: Math.max(...snaps.map((item) => item.gapM)),
      coordinates: snaps.map((item) => item.coordinate),
    });
  });
  parallelBoundaryMerges.sort((a, b) =>
    a.featureIds.join("|") < b.featureIds.join("|") ? -1 : 1,
  );

  const report = {
    generatedAt,
    source: {
      file: null,
      sha256: null,
      features: features.length,
      segments: segs.length,
    },
    params: {
      tolM: TOL,
      candidateM: CANDIDATE,
      clusterM: CLUSTER_M,
      minAngleDeg: MIN_ANGLE_DEG,
    },
    totals: {
      nodes: ordered.length,
      kind: ordered.reduce(
        (m, it) => ({ ...m, [it.kind]: (m[it.kind] ?? 0) + 1 }),
        {},
      ),
      gapNodes: ordered.filter((it) => it.gapM > 0).length,
      lowConfidence: ordered.filter((it) =>
        it.roads.some((r) => r.confidence === "low"),
      ).length,
      pairs: Object.keys(perPair).length,
      nearMiss: nearMiss.size,
      overlaps: overlaps.length,
      roadsWithNode: withNode.size,
      roadsTotal: features.length,
    },
    perPair,
    nearMiss: [...nearMiss.values()].sort((a, b) => a.gapM - b.gapM),
    isolated,
    overlaps,
    selfIntersections,
    parallelBoundaryMerges,
  };

  return { roads, intersections, report };
}
