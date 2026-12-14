/**
 * draft-core.mjs - 学区草稿的纯逻辑：边可用性、图搜索、共边复用、编辑与确定性序列化
 *
 * 契约：docs/planning/草稿字段冻结清单.md
 *       docs/archive/planning/地图点选式学区边界工具实施方案.md 2.2–3.5
 *
 * 本模块不读文件、不访问 DOM、不使用 Node API，浏览器与 Node 测试共用。
 * 所有选择只产生 edgeRefs，任何函数都不产生经纬度字段。
 */

/** 草稿结构版本（与 zone-draft-schema.mjs 保持一致） */
export const DRAFT_SCHEMA_VERSION = 1;

const clone = (value) => JSON.parse(JSON.stringify(value));

const collectStepTexts = (zoneSpec) => {
  const map = {};
  (zoneSpec?.rings ?? []).forEach((ring) =>
    (ring.steps ?? []).forEach((step) => {
      map[step.stepId] = step.text ?? "";
    }),
  );
  return map;
};

const collectStepGeometryRefs = (zoneSpec) => {
  const rulings = new Map(
    (zoneSpec?.boundaryRulings ?? []).map((ruling) => [ruling.rulingId, ruling]),
  );
  const map = {};
  (zoneSpec?.rings ?? []).forEach((ring) =>
    (ring.steps ?? []).forEach((step) => {
      const featureIds = new Set();
      const edgeIds = new Set();
      (step.rulingIds ?? []).forEach((rulingId) => {
        const refs = rulings.get(rulingId)?.geometryRefs;
        (refs?.featureIds ?? []).forEach((featureId) => featureIds.add(featureId));
        (refs?.edgeIds ?? []).forEach((edgeId) => edgeIds.add(edgeId));
      });
      map[step.stepId] = {
        featureIds: [...featureIds],
        edgeIds: [...edgeIds],
      };
    }),
  );
  return map;
};

const collectStepSides = (zoneSpec) => {
  const map = {};
  (zoneSpec?.rings ?? []).forEach((ring) =>
    (ring.steps ?? []).forEach((step) => {
      map[step.stepId] = step.side ?? null;
    }),
  );
  return map;
};

/** 判断边能否被学区引用，返回 {selectable, reason} */
export const edgeAvailability = (edge, nodeMap) => {
  if (!edge) return { selectable: false, reason: "边不存在" };
  if (edge.lifecycle !== "active") {
    return { selectable: false, reason: `边已${edge.lifecycle === "retired" ? "退役" : "停用"}` };
  }
  if (edge.boundaryEligible !== true) {
    return { selectable: false, reason: "所属要素不可作为学区边界" };
  }
  for (const nodeId of [edge.fromNodeId, edge.toNodeId]) {
    const node = nodeMap.get(nodeId);
    if (!node) return { selectable: false, reason: `端点节点 ${nodeId} 缺失` };
    if (node.lifecycle && node.lifecycle !== "active") {
      return { selectable: false, reason: `端点节点 ${nodeId} 已退役` };
    }
    if (node.connectionType && node.connectionType !== "connected") {
      return {
        selectable: false,
        reason: `端点节点 ${nodeId} 不可通行（${node.connectionType}）`,
      };
    }
  }
  return { selectable: true, reason: null };
};

export const nodeMapOf = (nodes) =>
  new Map((nodes ?? []).map((node) => [node.nodeId, node]));

export const edgeMapOf = (edges) =>
  new Map((edges ?? []).map((edge) => [edge.edgeId, edge]));

/** 边的规范方向端点 */
export const edgeEndpoints = (edge, direction) => {
  if (direction === "reverse") {
    return { startNodeId: edge.toNodeId, endNodeId: edge.fromNodeId };
  }
  return { startNodeId: edge.fromNodeId, endNodeId: edge.toNodeId };
};

/**
 * 建立边占用索引：edgeId → [{zoneId, ringId, ringRole, stepId, direction}]
 * 只读取正式 zone_specs 的步骤 edgeRefs，不推断业务含义。
 */
export const buildUsageIndex = (zoneSpecs) => {
  const index = new Map();
  (zoneSpecs?.zones ?? []).forEach((zone) => {
    (zone.rings ?? []).forEach((ring) => {
      (ring.steps ?? []).forEach((step) => {
        (step.edgeRefs ?? []).forEach((ref) => {
          if (!ref?.edgeId) return;
          if (!index.has(ref.edgeId)) index.set(ref.edgeId, []);
          index.get(ref.edgeId).push({
            zoneId: zone.zoneId,
            zoneName: zone.zoneName ?? zone.zoneId,
            ringId: ring.ringId,
            ringRole: ring.role,
            stepId: step.stepId,
            direction: ref.direction,
          });
        });
      });
    });
  });
  index.forEach((list) =>
    list.sort((left, right) =>
      `${left.zoneId}|${left.ringId}|${left.stepId}` <
      `${right.zoneId}|${right.ringId}|${right.stepId}`
        ? -1
        : 1,
    ),
  );
  return index;
};

const compareEdge = (left, right) =>
  left.edgeId < right.edgeId ? -1 : left.edgeId > right.edgeId ? 1 : 0;

const createMinHeap = (compare) => {
  const items = [];
  const swap = (left, right) => {
    [items[left], items[right]] = [items[right], items[left]];
  };
  const bubbleUp = (index) => {
    let current = index;
    while (current > 0) {
      const parent = (current - 1) >> 1;
      if (compare(items[current], items[parent]) >= 0) break;
      swap(current, parent);
      current = parent;
    }
  };
  const sinkDown = (index) => {
    let current = index;
    for (;;) {
      const left = current * 2 + 1;
      const right = left + 1;
      let smallest = current;
      if (left < items.length && compare(items[left], items[smallest]) < 0) smallest = left;
      if (right < items.length && compare(items[right], items[smallest]) < 0) smallest = right;
      if (smallest === current) break;
      swap(current, smallest);
      current = smallest;
    }
  };
  return {
    push(item) {
      items.push(item);
      bubbleUp(items.length - 1);
    },
    pop() {
      if (items.length === 0) return null;
      const [top] = items;
      const last = items.pop();
      if (items.length > 0) {
        items[0] = last;
        sinkDown(0);
      }
      return top;
    },
    get size() {
      return items.length;
    },
  };
};

const pathKeyOf = (refs) =>
  refs.map((ref) => `${ref.edgeId}${ref.direction === "reverse" ? "<" : ">"}`).join("|");

/**
 * 枚举两个节点之间的候选路径，按总长度升序返回（等长按边序列字典序）。
 * 零条、一条、多条都原样返回，绝不自动选择。
 *
 * 采用按长度优先的搜索：短路径先出，避免深度优先在长支路上耗尽预算后
 * 漏掉相邻的直连通路。分支超过 maxDepth 或搜索超出预算时只放弃该部分，
 * 已找到的候选仍然返回，并以 truncated 标记结果不完整。
 *
 * @returns {{paths: Array, truncated: boolean, reason: string|null}}
 */
export const findCandidatePaths = ({
  fromNodeId,
  toNodeId,
  edges,
  nodes,
  maxPaths = 20,
  maxDepth = 64,
  maxExpansions = 20000,
}) => {
  const nodeMap = nodeMapOf(nodes);
  const usable = [];
  (edges ?? []).forEach((edge) => {
    if (edgeAvailability(edge, nodeMap).selectable) usable.push(edge);
  });
  usable.sort(compareEdge);
  const usableMap = edgeMapOf(usable);

  const adjacency = new Map();
  usable.forEach((edge) => {
    const push = (from, to, direction) => {
      if (!adjacency.has(from)) adjacency.set(from, []);
      adjacency.get(from).push({ edge, toNodeId: to, direction });
    };
    push(edge.fromNodeId, edge.toNodeId, "forward");
    push(edge.toNodeId, edge.fromNodeId, "reverse");
  });
  adjacency.forEach((list) =>
    list.sort((left, right) =>
      left.edge.edgeId === right.edge.edgeId
        ? 0
        : left.edge.edgeId < right.edge.edgeId
          ? -1
          : 1,
    ),
  );

  if (!nodeMap.has(fromNodeId) || !nodeMap.has(toNodeId)) {
    return { paths: [], truncated: false, reason: "起点或终点节点不存在" };
  }
  if (fromNodeId === toNodeId) {
    return { paths: [], truncated: false, reason: "起点与终点相同，不构成路径" };
  }

  const paths = [];
  let truncated = false;
  let expansions = 0;

  const queue = createMinHeap(
    (left, right) => left.lengthM - right.lengthM || (left.key < right.key ? -1 : 1),
  );
  queue.push({
    nodeId: fromNodeId,
    refs: [],
    visited: new Set([fromNodeId]),
    lengthM: 0,
    key: "",
  });

  while (queue.size > 0) {
    if (paths.length >= maxPaths) {
      truncated = true;
      break;
    }
    if (expansions >= maxExpansions) {
      truncated = true;
      break;
    }

    const state = queue.pop();
    expansions += 1;
    if (state.nodeId === toNodeId) {
      const lengthM = state.refs.reduce(
        (sum, ref) => sum + (usableMap.get(ref.edgeId)?.lengthM ?? 0),
        0,
      );
      paths.push({
        edgeRefs: state.refs.map((ref) => ({ ...ref })),
        nodeIds: [fromNodeId, ...state.refs.map((ref) => ref.endNodeId)],
        lengthM: Math.round(lengthM * 10) / 10,
        featureIds: [...new Set(state.refs.map((ref) => usableMap.get(ref.edgeId)?.featureId))],
      });
      continue;
    }
    if (state.refs.length >= maxDepth) {
      truncated = true;
      continue;
    }

    const nextEdges = adjacency.get(state.nodeId) ?? [];
    for (const { edge, toNodeId: nextNodeId, direction } of nextEdges) {
      if (state.visited.has(nextNodeId)) continue;
      const visited = new Set(state.visited);
      visited.add(nextNodeId);
      const refs = [
        ...state.refs,
        { edgeId: edge.edgeId, direction, endNodeId: nextNodeId },
      ];
      queue.push({
        nodeId: nextNodeId,
        refs,
        visited,
        lengthM: state.lengthM + (edge.lengthM ?? 0),
        key: pathKeyOf(refs),
      });
    }
  }

  return {
    paths,
    truncated,
    reason:
      paths.length > 0
        ? null
        : truncated
          ? "搜索被截断：范围内未找到完整通路，请缩小起终点范围或人工指定中间节点"
          : "无符合条件的通路",
  };
};

/** 把正式学区中已绑定的连续边整理成可复用链 */
export const buildZoneEdgeChains = (zoneSpecs, edges) => {
  const edgeMap = edgeMapOf(edges);
  const chains = [];
  (zoneSpecs?.zones ?? []).forEach((zone) => {
    (zone.rings ?? []).forEach((ring) => {
      const refs = [];
      (ring.steps ?? []).forEach((step) => {
        (step.edgeRefs ?? []).forEach((ref) => {
          if (edgeMap.has(ref.edgeId)) refs.push({ ...ref, stepId: step.stepId });
        });
      });
      if (refs.length === 0) return;

      let lengthM = 0;
      let contiguous = true;
      let previousEnd = null;
      const nodeIds = [];
      refs.forEach((ref, index) => {
        const edge = edgeMap.get(ref.edgeId);
        const { startNodeId, endNodeId } = edgeEndpoints(edge, ref.direction);
        if (index === 0) nodeIds.push(startNodeId);
        else if (previousEnd !== startNodeId) contiguous = false;
        nodeIds.push(endNodeId);
        previousEnd = endNodeId;
        lengthM += edge.lengthM ?? 0;
      });
      chains.push({
        zoneId: zone.zoneId,
        zoneName: zone.zoneName ?? zone.zoneId,
        ringId: ring.ringId,
        ringRole: ring.role,
        contiguous,
        refs,
        nodeIds,
        lengthM: Math.round(lengthM * 10) / 10,
      });
    });
  });
  return chains.sort((left, right) =>
    `${left.zoneId}|${left.ringId}` < `${right.zoneId}|${right.ringId}` ? -1 : 1,
  );
};

/**
 * 候选共边复用链：其他学区已用过的连续边。
 * atNodeId 给定时只返回经过该节点的链，方便“从当前终点继续”。
 */
export const findReuseOptions = ({
  zoneSpecs,
  edges,
  excludeZoneId = null,
  atNodeId = null,
}) =>
  buildZoneEdgeChains(zoneSpecs, edges).filter((chain) => {
    if (!chain.contiguous) return false;
    if (excludeZoneId && chain.zoneId === excludeZoneId) return false;
    if (atNodeId && !chain.nodeIds.includes(atNodeId)) return false;
    return true;
  });

/** 展开 edgeRefs 为坐标序列；reverse 时倒序，接缝去重 */
export const expandRefsToCoordinates = (refs, edges, featureMap) => {
  const edgeMap = edgeMapOf(edges);
  const coordinates = [];
  refs.forEach((ref) => {
    const edge = edgeMap.get(ref.edgeId);
    if (!edge) return;
    const feature = featureMap.get(edge.featureId);
    const geometry = feature?.geometry ?? feature;
    const parts =
      geometry?.type === "LineString"
        ? [geometry.coordinates]
        : geometry?.type === "MultiLineString"
          ? geometry.coordinates
          : [];
    const part = parts[edge.partIndex];
    if (!part) return;
    let segment = part.slice(edge.fromVertexIndex, edge.toVertexIndex + 1);
    if (ref.direction === "reverse") segment = [...segment].reverse();
    segment.forEach((coordinate, index) => {
      if (coordinates.length > 0 && index === 0) {
        const last = coordinates[coordinates.length - 1];
        if (last[0] === coordinate[0] && last[1] === coordinate[1]) return;
      }
      coordinates.push([coordinate[0], coordinate[1]]);
    });
  });
  return coordinates;
};

/** 环几何指标：顶点数、bbox、面积、质心、方向 */
export const ringMetrics = (coordinates) => {
  if (!Array.isArray(coordinates) || coordinates.length < 3) {
    return {
      vertexCount: coordinates?.length ?? 0,
      bbox: null,
      areaM2: 0,
      centroid: null,
      orientation: null,
    };
  }
  const lngs = coordinates.map((coordinate) => coordinate[0]);
  const lats = coordinates.map((coordinate) => coordinate[1]);
  const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
  const metersPerLng = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const metersPerLat = 110540;
  const originLng = lngs[0];
  const originLat = lats[0];
  const points = coordinates.map(([lng, lat]) => [
    (lng - originLng) * metersPerLng,
    (lat - originLat) * metersPerLat,
  ]);

  let twiceArea = 0;
  let centroidX = 0;
  let centroidY = 0;
  for (let index = 0; index < points.length; index += 1) {
    const [x1, y1] = points[index];
    const [x2, y2] = points[(index + 1) % points.length];
    const cross = x1 * y2 - x2 * y1;
    twiceArea += cross;
    centroidX += (x1 + x2) * cross;
    centroidY += (y1 + y2) * cross;
  }
  const areaM2 = Math.abs(twiceArea / 2);
  const centroid =
    twiceArea === 0
      ? null
      : [
          Math.round((originLng + centroidX / (3 * twiceArea) / metersPerLng) * 1e7) / 1e7,
          Math.round((originLat + centroidY / (3 * twiceArea) / metersPerLat) * 1e7) / 1e7,
        ];

  return {
    vertexCount: coordinates.length,
    bbox: [
      Math.min(...lngs),
      Math.min(...lats),
      Math.max(...lngs),
      Math.max(...lats),
    ],
    areaM2: Math.round(areaM2),
    centroid,
    orientation: twiceArea > 0 ? "ccw" : "cw",
  };
};

const centroidDistance = (left, right) => {
  if (!left || !right) return null;
  const lat = ((left[1] + right[1]) / 2) * (Math.PI / 180);
  const dx = (left[0] - right[0]) * 111320 * Math.cos(lat);
  const dy = (left[1] - right[1]) * 110540;
  return Math.round(Math.hypot(dx, dy));
};

const orientation = (a, b, c) => {
  const value = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (Math.abs(value) < 1e-12) return 0;
  return value > 0 ? 1 : -1;
};

const onSegment = (a, b, c) =>
  Math.min(a[0], b[0]) <= c[0] &&
  c[0] <= Math.max(a[0], b[0]) &&
  Math.min(a[1], b[1]) <= c[1] &&
  c[1] <= Math.max(a[1], b[1]);

const segmentsIntersect = (p1, p2, p3, p4) => {
  const o1 = orientation(p1, p2, p3);
  const o2 = orientation(p1, p2, p4);
  const o3 = orientation(p3, p4, p1);
  const o4 = orientation(p3, p4, p2);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, p3)) return true;
  if (o2 === 0 && onSegment(p1, p2, p4)) return true;
  if (o3 === 0 && onSegment(p3, p4, p1)) return true;
  if (o4 === 0 && onSegment(p3, p4, p2)) return true;
  return false;
};

/**
 * 检查派生环自交（含闭合段）；相邻段共享端点不算自交。
 * 返回 [{ segmentA, segmentB }]，为空表示无自交。
 */
export const findSelfIntersections = (coordinates) => {
  if (!Array.isArray(coordinates) || coordinates.length < 4) return [];
  const points =
    coordinates[0][0] === coordinates[coordinates.length - 1][0] &&
    coordinates[0][1] === coordinates[coordinates.length - 1][1]
      ? coordinates.slice(0, -1)
      : coordinates;
  if (points.length < 3) return [];
  const segments = points.map((point, index) => [
    point,
    points[(index + 1) % points.length],
  ]);
  const hits = [];
  for (let left = 0; left < segments.length; left += 1) {
    for (let right = left + 1; right < segments.length; right += 1) {
      const adjacent =
        right === left + 1 || (left === 0 && right === segments.length - 1);
      if (adjacent) continue;
      if (segmentsIntersect(segments[left][0], segments[left][1], segments[right][0], segments[right][1])) {
        hits.push({ segmentA: left, segmentB: right });
      }
    }
  }
  return hits;
};
/** 新旧环指标差异 */
export const diffRingMetrics = (derived, existing) => ({
  areaM2Delta: (derived?.areaM2 ?? 0) - (existing?.areaM2 ?? 0),
  areaRatio:
    existing?.areaM2 > 0
      ? Math.round(((derived?.areaM2 ?? 0) / existing.areaM2) * 1000) / 1000
      : null,
  vertexCountDelta: (derived?.vertexCount ?? 0) - (existing?.vertexCount ?? 0),
  centroidDistanceM: centroidDistance(derived?.centroid, existing?.centroid),
  bboxDelta: {
    minLng:
      Math.round(((derived?.bbox?.[0] ?? 0) - (existing?.bbox?.[0] ?? 0)) * 1e7) / 1e7,
    minLat:
      Math.round(((derived?.bbox?.[1] ?? 0) - (existing?.bbox?.[1] ?? 0)) * 1e7) / 1e7,
    maxLng:
      Math.round(((derived?.bbox?.[2] ?? 0) - (existing?.bbox?.[2] ?? 0)) * 1e7) / 1e7,
    maxLat:
      Math.round(((derived?.bbox?.[3] ?? 0) - (existing?.bbox?.[3] ?? 0)) * 1e7) / 1e7,
  },
});

/**
 * 创建环结构（沿用正式 ring 与步骤顺序）
 * preloadEdgeRefs=true 时把正式数据里已绑定的边带入编辑器，便于在既有结果上局部修改。
 */
export const ringsFromZoneSpec = (zoneSpec, { preloadEdgeRefs = false } = {}) => {
  const formalOuter = (zoneSpec?.rings ?? []).find((ring) => ring.role === "outer");
  return (zoneSpec?.rings ?? []).map((ring) => ({
    role: ring.role,
    appliesToRingId: ring.role === "hole" ? formalOuter?.ringId ?? null : null,
    steps: (ring.steps ?? []).map((step) => ({
      stepId: step.stepId,
      edgeRefs: preloadEdgeRefs
        ? (step.edgeRefs ?? []).map((ref) => ({
            edgeId: ref.edgeId,
            direction: ref.direction,
          }))
        : [],
    })),
  }));
};

export const createDraftId = ({ zoneId, date, sequence }) =>
  `draft_${zoneId}_${date.replace(/-/g, "")}_${String(sequence).padStart(2, "0")}`;

/** 同区同日下一个草稿序号 */
export const nextDraftSequence = (draftIds, { zoneId, date }) => {
  const prefix = createDraftId({ zoneId, date, sequence: 0 }).slice(0, -2);
  const used = (draftIds ?? [])
    .filter((id) => typeof id === "string" && id.startsWith(prefix))
    .map((id) => Number(id.slice(-2)))
    .filter((value) => Number.isInteger(value));
  return (used.length > 0 ? Math.max(...used) : 0) + 1;
};

/** 编辑器初始状态：可新建，也可从已有草稿恢复 */
export const createEditorState = ({
  zoneSpec,
  draft = null,
  draftId = null,
  createdBy = "用户",
  date = null,
  preloadBoundEdges = false,
}) => {
  const today = date ?? new Date().toISOString().slice(0, 10);
  if (draft) {
    return {
      zoneId: draft.zoneId,
      boundaryText: draft.boundaryText,
      draftId: draft.draftId,
      schemaVersion: DRAFT_SCHEMA_VERSION,
      status: draft.status,
      createdBy: draft.createdBy,
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt,
      rejectReason: draft.rejectReason ?? null,
      rings: clone(draft.rings ?? []),
      operations: clone(draft.operations ?? []),
      stepTexts: collectStepTexts(zoneSpec),
      stepGeometryRefs: collectStepGeometryRefs(zoneSpec),
      stepSides: collectStepSides(zoneSpec),
      undoStack: [],
      redoStack: [],
    };
  }
  if (!zoneSpec) throw new Error("创建编辑器状态需要 zoneSpec 或已有草稿");
  return {
    zoneId: zoneSpec.zoneId,
    boundaryText: zoneSpec.boundaryText,
    draftId: draftId ?? createDraftId({ zoneId: zoneSpec.zoneId, date: today, sequence: 1 }),
    schemaVersion: DRAFT_SCHEMA_VERSION,
    status: "editing",
    createdBy,
    createdAt: today,
    updatedAt: today,
    rejectReason: null,
    rings: ringsFromZoneSpec(zoneSpec, { preloadEdgeRefs: preloadBoundEdges }),
    operations: [],
    stepTexts: collectStepTexts(zoneSpec),
    stepGeometryRefs: collectStepGeometryRefs(zoneSpec),
    stepSides: collectStepSides(zoneSpec),
    undoStack: [],
    redoStack: [],
  };
};

const ringOf = (state, ringIndex) => state.rings[ringIndex] ?? null;

const stepOf = (ring, stepId) => (ring?.steps ?? []).find((step) => step.stepId === stepId) ?? null;

/** 环内已绑定边的有序展开（按步骤顺序） */
export const flattenRingRefs = (ring) =>
  (ring?.steps ?? []).flatMap((step) => (step.edgeRefs ?? []).map((ref) => ({ ...ref })));

const pushOperation = (state, operation) => {
  state.operations.push(operation);
};

const recordMutation = (state, operation, previousRings) => {
  state.undoStack.push({ operation, previousRings });
  state.redoStack = [];
  state.updatedAt = operation.decidedAt;
  pushOperation(state, operation);
};

const textOfStep = (state, stepId) => {
  if (state.stepTexts?.[stepId] !== undefined) return state.stepTexts[stepId];
  for (const ring of state.rings ?? []) {
    const step = (ring.steps ?? []).find((item) => item.stepId === stepId);
    if (step?.text !== undefined) return step.text;
  }
  return "";
};

const makeOperation = ({ type, stepId, edgeId, decidedBy, decidedAt, textRef }) => {
  const operation = { type, stepId, edgeId, decidedBy, decidedAt };
  if (textRef !== undefined) operation.textRef = textRef;
  return operation;
};

/**
 * 选择一条边：
 * - 只接受 active、boundaryEligible、两端 connected 的边；
 * - 只保证当前步骤内首尾相接，允许追加或前置，点击顺序不影响结果；
 * - 跨步骤方向不在此处推断，由 planRingOrientation 按正式步骤顺序统一推导；
 * - 同一环内禁止重复引用。
 */
export const selectEdge = (state, { edges, nodes }, options) => {
  const {
    ringIndex,
    stepId,
    edgeId,
    decidedBy = state.createdBy,
    decidedAt = state.updatedAt,
    skipStepIds = [],
  } = options;
  const ring = ringOf(state, ringIndex);
  if (!ring) return { ok: false, error: "环不存在" };
  const step = stepOf(ring, stepId);
  if (!step) return { ok: false, error: `步骤 ${stepId} 不存在于该环` };
  if (skipStepIds.includes(stepId)) {
    return { ok: false, error: `步骤 ${stepId} 为说明步骤，不参与边绑定` };
  }

  const edgeMap = edgeMapOf(edges);
  const nodeMap = nodeMapOf(nodes);
  const edge = edgeMap.get(edgeId);
  const availability = edgeAvailability(edge, nodeMap);
  if (!availability.selectable) return { ok: false, error: availability.reason };
  const geometryRefs = state.stepGeometryRefs?.[stepId];
  const hasGeometryRefs =
    (geometryRefs?.featureIds?.length ?? 0) > 0 ||
    (geometryRefs?.edgeIds?.length ?? 0) > 0;
  const matchesGeometryRefs =
    geometryRefs?.edgeIds?.includes(edgeId) ||
    geometryRefs?.featureIds?.includes(edge.featureId);
  const warning =
    hasGeometryRefs && !matchesGeometryRefs
      ? `边 ${edgeId} 不属于步骤 ${stepId} 的裁定几何（仅提示，不阻断）`
      : null;

  const sideOfStep = (item) =>
    item?.side ?? state.stepSides?.[item?.stepId] ?? null;
  const targetIsExclusion = sideOfStep(step) === "排除";
  const owningSteps = ring.steps.filter((item) =>
    (item.edgeRefs ?? []).some((ref) => ref.edgeId === edgeId),
  );
  const sameCategoryOwner = owningSteps.find(
    (item) => (sideOfStep(item) === "排除") === targetIsExclusion,
  );
  if (sameCategoryOwner) {
    return {
      ok: false,
      error: `边 ${edgeId} 已在该环的${
        targetIsExclusion ? "排除" : "正常"
      }步骤 ${sameCategoryOwner.stepId} 中使用`,
    };
  }

  const refs = step.edgeRefs ?? [];
  let direction = "forward";
  let insertIndex = refs.length;

  // 同一要素的边被拓扑重建切分后，点击新边直接替换重叠的旧引用，
  // 避免失效引用卡在步骤链中间、导致整步无法继续绑定。
  const overlapIndex = refs.findIndex((ref) => {
    const item = edgeMap.get(ref.edgeId);
    if (!item || item.featureId !== edge.featureId) return false;
    if ((item.partIndex ?? 0) !== (edge.partIndex ?? 0)) return false;
    const oldFrom = Math.min(item.fromVertexIndex, item.toVertexIndex);
    const oldTo = Math.max(item.fromVertexIndex, item.toVertexIndex);
    const newFrom = Math.min(edge.fromVertexIndex, edge.toVertexIndex);
    const newTo = Math.max(edge.fromVertexIndex, edge.toVertexIndex);
    return newFrom < oldTo && oldFrom < newTo;
  });
  if (overlapIndex >= 0) {
    const replacedEdge = edgeMap.get(refs[overlapIndex].edgeId);
    const replacedDirection = refs[overlapIndex].direction;
    const wasAscending =
      replacedDirection === "forward"
        ? replacedEdge.fromVertexIndex < replacedEdge.toVertexIndex
        : replacedEdge.toVertexIndex < replacedEdge.fromVertexIndex;
    const isAscending = edge.fromVertexIndex < edge.toVertexIndex;
    direction = wasAscending === isAscending ? "forward" : "reverse";
    const previousRings = clone(state.rings);
    step.edgeRefs = refs.map((ref, index) => (index === overlapIndex ? { edgeId, direction } : ref));
    recordMutation(
      state,
      makeOperation({
        type: "selectEdge",
        stepId,
        edgeId,
        decidedBy,
        decidedAt,
        textRef: textOfStep(state, stepId),
      }),
      previousRings,
    );
    return {
      ok: true,
      direction,
      warning: `已用 ${edgeId} 替换同一路段上的 ${refs[overlapIndex].edgeId}`,
    };
  }

  if (refs.length > 0) {
    const firstEdge = edgeMap.get(refs[0].edgeId);
    const lastEdge = edgeMap.get(refs[refs.length - 1].edgeId);
    if (!firstEdge || !lastEdge) {
      return { ok: false, error: `步骤 ${stepId} 内已有边无法解析` };
    }
    const firstStart = edgeEndpoints(firstEdge, refs[0].direction).startNodeId;
    const lastEnd = edgeEndpoints(lastEdge, refs[refs.length - 1].direction).endNodeId;
    if (edge.fromNodeId === lastEnd) {
      direction = "forward";
    } else if (edge.toNodeId === lastEnd) {
      direction = "reverse";
    } else if (edge.toNodeId === firstStart) {
      direction = "forward";
      insertIndex = 0;
    } else if (edge.fromNodeId === firstStart) {
      direction = "reverse";
      insertIndex = 0;
    } else {
      return {
        ok: false,
        error: `断链：${edgeId} 的端点为 ${edge.fromNodeId}/${edge.toNodeId}，当前步骤链端点为 ${firstStart}/${lastEnd}`,
      };
    }
  }

  const previousRings = clone(state.rings);
  step.edgeRefs = [...refs];
  step.edgeRefs.splice(insertIndex, 0, { edgeId, direction });
  recordMutation(
    state,
    makeOperation({
      type: "selectEdge",
      stepId,
      edgeId,
      decidedBy,
      decidedAt,
      textRef: textOfStep(state, stepId),
    }),
    previousRings,
  );
  return { ok: true, direction, warning };
};

export const unselectEdge = (state, options) => {
  const {
    ringIndex,
    stepId,
    edgeId,
    decidedBy = state.createdBy,
    decidedAt = state.updatedAt,
  } = options;
  const ring = ringOf(state, ringIndex);
  const step = stepOf(ring, stepId);
  if (!step) return { ok: false, error: `步骤 ${stepId} 不存在于该环` };
  const index = (step.edgeRefs ?? []).findIndex((ref) => ref.edgeId === edgeId);
  if (index < 0) return { ok: false, error: `边 ${edgeId} 不在该步骤中` };

  const previousRings = clone(state.rings);
  step.edgeRefs.splice(index, 1);
  recordMutation(
    state,
    makeOperation({
      type: "unselectEdge",
      stepId,
      edgeId,
      decidedBy,
      decidedAt,
      textRef: textOfStep(state, stepId),
    }),
    previousRings,
  );
  return { ok: true };
};

export const reverseEdge = (state, options) => {
  const {
    ringIndex,
    stepId,
    edgeId,
    decidedBy = state.createdBy,
    decidedAt = state.updatedAt,
  } = options;
  const ring = ringOf(state, ringIndex);
  const step = stepOf(ring, stepId);
  if (!step) return { ok: false, error: `步骤 ${stepId} 不存在于该环` };
  const ref = (step.edgeRefs ?? []).find((item) => item.edgeId === edgeId);
  if (!ref) return { ok: false, error: `边 ${edgeId} 不在该步骤中` };

  const previousRings = clone(state.rings);
  ref.direction = ref.direction === "forward" ? "reverse" : "forward";
  recordMutation(
    state,
    makeOperation({
      type: "reverseEdge",
      stepId,
      edgeId,
      decidedBy,
      decidedAt,
      textRef: textOfStep(state, stepId),
    }),
    previousRings,
  );
  return { ok: true, direction: ref.direction };
};

/**
 * 反转整个步骤：边顺序倒置并逐条翻转方向。
 * 多边步骤无法靠单条 reverseEdge 修正整体走向，必须整步反转。
 */
export const reverseStep = (state, options) => {
  const { ringIndex, stepId, decidedBy = state.createdBy, decidedAt = state.updatedAt } =
    options;
  const ring = ringOf(state, ringIndex);
  const step = stepOf(ring, stepId);
  if (!step) return { ok: false, error: `步骤 ${stepId} 不存在于该环` };
  const refs = step.edgeRefs ?? [];
  if (refs.length === 0) return { ok: true };

  const previousRings = clone(state.rings);
  step.edgeRefs = refs
    .slice()
    .reverse()
    .map((ref) => ({
      ...ref,
      direction: ref.direction === "forward" ? "reverse" : "forward",
    }));
  recordMutation(
    state,
    makeOperation({
      type: "reverseStep",
      stepId,
      edgeId: null,
      decidedBy,
      decidedAt,
      textRef: textOfStep(state, stepId),
    }),
    previousRings,
  );
  return { ok: true };
};

export const clearStep = (state, options) => {
  const { ringIndex, stepId, decidedBy = state.createdBy, decidedAt = state.updatedAt } =
    options;
  const ring = ringOf(state, ringIndex);
  const step = stepOf(ring, stepId);
  if (!step) return { ok: false, error: `步骤 ${stepId} 不存在于该环` };
  if ((step.edgeRefs ?? []).length === 0) return { ok: true };
  const previousRings = clone(state.rings);
  step.edgeRefs = [];
  recordMutation(
    state,
    makeOperation({
      type: "clearStep",
      stepId,
      edgeId: null,
      decidedBy,
      decidedAt,
      textRef: textOfStep(state, stepId),
    }),
    previousRings,
  );
  return { ok: true };
};

export const clearRing = (state, options) => {
  const { ringIndex, decidedBy = state.createdBy, decidedAt = state.updatedAt } = options;
  const ring = ringOf(state, ringIndex);
  if (!ring) return { ok: false, error: "环不存在" };
  if (flattenRingRefs(ring).length === 0) return { ok: true };
  const previousRings = clone(state.rings);
  ring.steps.forEach((step) => {
    step.edgeRefs = [];
  });
  recordMutation(
    state,
    makeOperation({
      type: "clearRing",
      stepId: null,
      edgeId: null,
      decidedBy,
      decidedAt,
    }),
    previousRings,
  );
  return { ok: true };
};

/**
 * 在草稿中新建一个「排除」步骤（不修改正式 zone_specs，导入时才登记 ID 并落盘）。
 * 新建步骤以 draftCreated 标记，编辑器用它区分正式步骤与本次新建步骤。
 * 结构性变更会清空撤销/重做栈，避免历史快照缺少该步骤。
 */
export const addExclusionStep = (
  state,
  { ringIndex, decidedAt = state.updatedAt, text } = {},
) => {
  const ring = ringOf(state, ringIndex);
  if (!ring) return { ok: false, error: "环不存在" };
  if (ring.role !== "outer") {
    return { ok: false, error: "排除区域只能加在外环（outer）" };
  }
  const used = new Set(
    state.rings.flatMap((item) => (item.steps ?? []).map((step) => step.stepId)),
  );
  let sequence = 1;
  let stepId = `zs_new_${sequence}`;
  while (used.has(stepId)) {
    sequence += 1;
    stepId = `zs_new_${sequence}`;
  }
  const stepText = text ?? `排除区域 ${sequence}（编辑器新建）`;
  ring.steps.push({
    stepId,
    edgeRefs: [],
    side: "排除",
    text: stepText,
    sourceType: "boundaryRuling",
    rulingIds: [],
    draftCreated: true,
  });
  state.stepSides = { ...(state.stepSides ?? {}), [stepId]: "排除" };
  state.stepTexts = { ...(state.stepTexts ?? {}), [stepId]: stepText };
  state.undoStack = [];
  state.redoStack = [];
  state.updatedAt = decidedAt;
  return { ok: true, stepId };
};

/** 删除一个草稿新建的排除步骤（整步移除）；正式步骤请用 clearStep 仅清空绑定 */
export const removeDraftStep = (
  state,
  { ringIndex, stepId, decidedAt = state.updatedAt } = {},
) => {
  const ring = ringOf(state, ringIndex);
  const index = (ring?.steps ?? []).findIndex(
    (step) => step.stepId === stepId && step.draftCreated,
  );
  if (index < 0) return { ok: false, error: `步骤 ${stepId} 不是草稿新建步骤` };
  ring.steps.splice(index, 1);
  if (state.stepSides) delete state.stepSides[stepId];
  if (state.stepTexts) delete state.stepTexts[stepId];
  state.undoStack = [];
  state.redoStack = [];
  state.updatedAt = decidedAt;
  return { ok: true };
};

const compensationOperations = (state, entry, decidedBy, decidedAt) => {
  const { operation, previousRings } = entry;
  const textFor = (stepId) => textOfStep(state, stepId);
  if (operation.type === "selectEdge") {
    return [
      makeOperation({
        type: "unselectEdge",
        stepId: operation.stepId,
        edgeId: operation.edgeId,
        decidedBy,
        decidedAt,
        textRef: textFor(operation.stepId),
      }),
    ];
  }
  if (operation.type === "unselectEdge") {
    return [
      makeOperation({
        type: "selectEdge",
        stepId: operation.stepId,
        edgeId: operation.edgeId,
        decidedBy,
        decidedAt,
        textRef: textFor(operation.stepId),
      }),
    ];
  }
  if (operation.type === "reverseEdge" || operation.type === "reverseStep") {
    return [
      makeOperation({
        type: operation.type,
        stepId: operation.stepId,
        edgeId: operation.edgeId ?? null,
        decidedBy,
        decidedAt,
        textRef: textFor(operation.stepId),
      }),
    ];
  }
  // clearStep / clearRing：恢复被清掉的边，逐条写 selectEdge
  const restored = [];
  previousRings.forEach((ring) => {
    (ring.steps ?? []).forEach((step) => {
      if (operation.type === "clearStep" && step.stepId !== operation.stepId) return;
      (step.edgeRefs ?? []).forEach((ref) => {
        restored.push({ stepId: step.stepId, edgeId: ref.edgeId });
      });
    });
  });
  return restored.map((item) =>
    makeOperation({
      type: "selectEdge",
      stepId: item.stepId,
      edgeId: item.edgeId,
      decidedBy,
      decidedAt,
      textRef: textFor(item.stepId),
    }),
  );
};

/** 撤销：恢复上一份环快照，并追加补偿操作（不删除历史） */
export const undo = (state, { decidedBy = state.createdBy, decidedAt = state.updatedAt } = {}) => {
  if (state.undoStack.length === 0) return { ok: false, error: "没有可撤销的操作" };
  const entry = state.undoStack.pop();
  state.redoStack.push({ operation: entry.operation, afterRings: clone(state.rings) });
  state.rings = entry.previousRings;
  compensationOperations(state, entry, decidedBy, decidedAt).forEach((operation) =>
    pushOperation(state, operation),
  );
  state.updatedAt = decidedAt;
  return { ok: true };
};

/** 重做：恢复撤销前的环快照，并重新记录原操作 */
export const redo = (state, { decidedBy = state.createdBy, decidedAt = state.updatedAt } = {}) => {
  if (state.redoStack.length === 0) return { ok: false, error: "没有可重做的操作" };
  const entry = state.redoStack.pop();
  state.undoStack.push({ operation: entry.operation, previousRings: clone(state.rings) });
  state.rings = entry.afterRings;
  pushOperation(state, { ...entry.operation, decidedBy, decidedAt });
  state.updatedAt = decidedAt;
  return { ok: true };
};

const ringTraversal = (
  ring,
  edges,
  { skipStepIds = [], allowStepReversal = false } = {},
) => {
  const edgeMap = edgeMapOf(edges);
  const chains = (ring?.steps ?? [])
    .filter((step) => !skipStepIds.includes(step.stepId))
    .map((step) => {
      const refs = step.edgeRefs ?? [];
      if (refs.length === 0) return { stepId: step.stepId, start: null, end: null };
      let start = null;
      let end = null;
      for (const ref of refs) {
        const edge = edgeMap.get(ref.edgeId);
        if (!edge) return { stepId: step.stepId, start: null, end: null };
        const endpoints = edgeEndpoints(edge, ref.direction);
        if (end !== null && end !== endpoints.startNodeId) {
          return {
            stepId: step.stepId,
            start: null,
            end: null,
            reason: `${step.stepId} 内部断链：${end} ≠ ${endpoints.startNodeId}`,
          };
        }
        if (start === null) start = endpoints.startNodeId;
        end = endpoints.endNodeId;
      }
      return {
        stepId: step.stepId,
        start,
        end,
      };
    });

  const unbound = chains.filter((item) => item.start === null || item.end === null);
  if (unbound.length > 0) {
    return {
      ok: false,
      reason:
        unbound.find((item) => item.reason)?.reason ??
        `步骤 ${unbound.map((item) => item.stepId).join("、")} 未绑定或边无法解析`,
    };
  }
  if (chains.length === 0) return { ok: false, reason: "环内没有可绑定步骤" };

  const solutions = [];
  const first = chains[0];
  const visit = (ordered, unused, firstStart, previousEnd, reversedStepIds) => {
    if (unused.length === 0) {
      if (previousEnd === firstStart) {
        solutions.push({
          orderedStepIds: ordered.map((item) => item.stepId),
          reversedStepIds,
        });
      }
      return;
    }

    unused.forEach((item, index) => {
      const orientations = [{ start: item.start, end: item.end, reversed: false }];
      if (allowStepReversal && item.start !== item.end) {
        orientations.push({ start: item.end, end: item.start, reversed: true });
      }
      orientations.forEach((orientation) => {
        if (orientation.start !== previousEnd) return;
        visit(
          [...ordered, item],
          [...unused.slice(0, index), ...unused.slice(index + 1)],
          firstStart,
          orientation.end,
          orientation.reversed
            ? [...reversedStepIds, item.stepId]
            : reversedStepIds,
        );
      });
    });
  };

  const firstOrientations = [{ start: first.start, end: first.end, reversed: false }];
  if (allowStepReversal && first.start !== first.end) {
    firstOrientations.push({ start: first.end, end: first.start, reversed: true });
  }
  firstOrientations.forEach((orientation) => {
    visit(
      [first],
      chains.slice(1),
      orientation.start,
      orientation.end,
      orientation.reversed ? [first.stepId] : [],
    );
  });

  if (solutions.length === 0) {
    return { ok: false, reason: "断链/未闭合：已绑定步骤无法组成连续闭环" };
  }

  const canonicalOrder = (orderedStepIds) => {
    const [head, ...tail] = orderedStepIds;
    const reverse = [head, ...tail.slice().reverse()];
    return [orderedStepIds.join("|"), reverse.join("|")].sort()[0];
  };
  const topologies = new Set(solutions.map((item) => canonicalOrder(item.orderedStepIds)));
  if (topologies.size > 1) {
    return { ok: false, reason: "已绑定步骤可组成多个闭环，无法唯一确定环向" };
  }

  solutions.sort((left, right) => {
    const reversalDelta = left.reversedStepIds.length - right.reversedStepIds.length;
    if (reversalDelta !== 0) return reversalDelta;
    return left.orderedStepIds.join("|").localeCompare(right.orderedStepIds.join("|"));
  });
  return { ok: true, ...solutions[0] };
};

export const planRingTraversal = (ring, edges, { skipStepIds = [] } = {}) =>
  ringTraversal(ring, edges, { skipStepIds });

export const planRingOrientation = (ring, edges, { skipStepIds = [] } = {}) =>
  ringTraversal(ring, edges, { skipStepIds, allowStepReversal: true });

const refsInTraversalOrder = (ring, orderedStepIds) => {
  const byId = new Map((ring?.steps ?? []).map((step) => [step.stepId, step]));
  return orderedStepIds.flatMap((stepId) =>
    (byId.get(stepId)?.edgeRefs ?? []).map((ref) => ({ ...ref })),
  );
};

export const orderedRingRefs = (ring, edges, { skipStepIds = [] } = {}) => {
  const traversal = planRingTraversal(ring, edges, { skipStepIds });
  if (!traversal.ok) return traversal;
  return {
    ...traversal,
    refs: refsInTraversalOrder(ring, traversal.orderedStepIds),
  };
};

/** 排除步骤自身的闭合轮廓；与正常步骤共用同一条边是允许的 */
export const exclusionRingRefs = (ring, edges, { exclusionStepIds = [] } = {}) => {
  const steps = (ring?.steps ?? []).filter(
    (step) => exclusionStepIds.includes(step.stepId) && (step.edgeRefs ?? []).length > 0,
  );
  if (steps.length === 0) return { ok: true, refs: [], orderedStepIds: [] };
  const subRing = { ...ring, steps };
  const traversal = planRingTraversal(subRing, edges);
  if (!traversal.ok) return traversal;
  return {
    ...traversal,
    refs: refsInTraversalOrder(subRing, traversal.orderedStepIds),
  };
};

const reverseRefs = (refs) =>
  refs
    .slice()
    .reverse()
    .map((ref) => ({
      ...ref,
      direction: ref.direction === "forward" ? "reverse" : "forward",
    }));

const rotateToPlainStart = (refs, common) => {
  const index = refs.findIndex((ref) => !common.has(ref.edgeId));
  if (index < 0) return null;
  return [...refs.slice(index), ...refs.slice(0, index)];
};

const sharedRun = (refs, common) => {
  const start = refs.findIndex((ref) => common.has(ref.edgeId));
  if (start < 0) return null;
  let end = start;
  while (end + 1 < refs.length && common.has(refs[end + 1].edgeId)) end += 1;
  if (refs.slice(end + 1).some((ref) => common.has(ref.edgeId))) return { split: true };
  return { start, end };
};

/**
 * 把排除步骤解析成一到多个独立排除轮廓。
 * 先尝试所有排除步骤拼成一条联合轮廓（旧口径，如 zone_006 两段拼一条）；
 * 拼不成时按步骤各自成环，支持一个学区有多个互不相连的排除区域。
 */
export const exclusionOutlines = (ring, edges, { exclusionStepIds = [] } = {}) => {
  const bound = (ring?.steps ?? []).filter(
    (step) => exclusionStepIds.includes(step.stepId) && (step.edgeRefs ?? []).length > 0,
  );
  if (bound.length === 0) return { ok: true, list: [], reason: null };
  if (bound.length === 1) {
    const single = exclusionRingRefs(ring, edges, { exclusionStepIds: [bound[0].stepId] });
    if (!single.ok) return { ok: false, list: [], reason: `${bound[0].stepId} ${single.reason}` };
    return {
      ok: true,
      list: [{ refs: single.refs, stepIds: [bound[0].stepId] }],
      reason: null,
    };
  }
  const whole = exclusionRingRefs(ring, edges, { exclusionStepIds });
  if (whole.ok) {
    return {
      ok: true,
      list: [{ refs: whole.refs, stepIds: bound.map((step) => step.stepId) }],
      reason: null,
    };
  }
  const list = [];
  for (const step of bound) {
    const single = exclusionRingRefs(ring, edges, { exclusionStepIds: [step.stepId] });
    if (!single.ok) {
      return {
        ok: false,
        list: [],
        reason: `${step.stepId} 单独成环失败：${single.reason}`,
      };
    }
    list.push({ refs: single.refs, stepIds: [step.stepId] });
  }
  return { ok: true, list, reason: null };
};

/** 把环切成「非公共边」的连续段，记录每段首尾节点 */
const nonCommonGaps = (refs, common, edgeMap) => {
  const items = refs
    .map((ref) => {
      const edge = edgeMap.get(ref.edgeId);
      if (!edge) return null;
      const { startNodeId, endNodeId } = edgeEndpoints(edge, ref.direction);
      return { ref, startNodeId, endNodeId, isCommon: common.has(ref.edgeId) };
    })
    .filter(Boolean);
  const count = items.length;
  // 从一个「公共边之后的第一条非公共边」起算，避免把跨环首尾的连续段切成两段
  const start = items.findIndex(
    (item, index) => !item.isCommon && items[(index - 1 + count) % count].isCommon,
  );
  if (start < 0) return null;
  const rotated = [...items.slice(start), ...items.slice(0, start)];
  const gaps = [];
  let current = null;
  for (const item of rotated) {
    if (item.isCommon) {
      current = null;
      continue;
    }
    if (!current) {
      current = { startNodeId: item.startNodeId, endNodeId: item.endNodeId, refs: [] };
      gaps.push(current);
    }
    current.refs.push(item.ref);
    current.endNodeId = item.endNodeId;
  }
  return gaps;
};

/**
 * 公共边分成多段时（排除区把外环切断），把结果拆成多个闭合环。
 * 每个「外环非公共段」与其首尾节点相同的「排除轮廓非公共段」拼成一片。
 */
const splitByRuns = (baseRefs, outlineRefs, common, edgeMap) => {
  const baseGaps = nonCommonGaps(baseRefs, common, edgeMap);
  const outlineGaps = nonCommonGaps(outlineRefs, common, edgeMap);
  if (
    !baseGaps ||
    !outlineGaps ||
    baseGaps.length < 2 ||
    baseGaps.length !== outlineGaps.length
  ) {
    return null;
  }
  const used = new Set();
  const parts = [];
  for (const gap of baseGaps) {
    const index = outlineGaps.findIndex(
      (candidate, i) =>
        !used.has(i) &&
        ((candidate.startNodeId === gap.endNodeId &&
          candidate.endNodeId === gap.startNodeId) ||
          (candidate.startNodeId === gap.startNodeId &&
            candidate.endNodeId === gap.endNodeId)),
    );
    if (index < 0) return null;
    used.add(index);
    const match = outlineGaps[index];
    const oriented =
      match.startNodeId === gap.endNodeId ? match.refs : reverseRefs(match.refs);
    const orientedStart = match.startNodeId === gap.endNodeId
      ? match.startNodeId
      : match.endNodeId;
    if (orientedStart !== gap.endNodeId) return null;
    parts.push([...gap.refs, ...oriented]);
  }
  return parts.length >= 2 ? parts : null;
};

/** 用一条排除轮廓替换外环的一段公共边（差集），无公共边时返回洞 */
const subtractOutline = (baseRefs, outlineRefs, edges) => {
  const edgeMap = edgeMapOf(edges);
  const info = (ref) => {
    const edge = edgeMap.get(ref.edgeId);
    if (!edge) return null;
    const { startNodeId, endNodeId } = edgeEndpoints(edge, ref.direction);
    return { ref, startNodeId, endNodeId };
  };

  const baseIds = new Set(baseRefs.map((ref) => ref.edgeId));
  const outlineIds = new Set(outlineRefs.map((ref) => ref.edgeId));
  const common = new Set([...baseIds].filter((id) => outlineIds.has(id)));

  if (common.size === 0) {
    return { ok: true, parts: [baseRefs], holes: [outlineRefs], sharedEdgeIds: [] };
  }

  const rotatedBase = rotateToPlainStart(baseRefs, common);
  const rotatedOutline = rotateToPlainStart(outlineRefs, common);
  if (!rotatedBase || !rotatedOutline) {
    return { ok: false, reason: "排除轮廓与外环完全重合" };
  }
  const baseRun = sharedRun(rotatedBase, common);
  const outlineRun = sharedRun(rotatedOutline, common);
  if (!baseRun || !outlineRun) {
    return { ok: false, reason: "排除轮廓与外环的公共边不连续，无法确定差集边界" };
  }
  if (baseRun.split || outlineRun.split) {
    // 公共边分成多段：排除区把外环切断，差集结果拆成多片
    const splitParts = splitByRuns(baseRefs, outlineRefs, common, edgeMap);
    if (!splitParts) {
      return { ok: false, reason: "排除轮廓与外环的公共边不连续，无法确定差集边界" };
    }
    return { ok: true, parts: splitParts, holes: [], sharedEdgeIds: [...common] };
  }

  const baseShared = rotatedBase.slice(baseRun.start, baseRun.end + 1).map(info);
  const outlineShared = rotatedOutline
    .slice(outlineRun.start, outlineRun.end + 1)
    .map(info);
  if (baseShared.some((item) => !item) || outlineShared.some((item) => !item)) {
    return { ok: false, reason: "排除轮廓或外环引用了无法解析的边" };
  }

  const baseNodes = [baseShared[0].startNodeId, ...baseShared.map((item) => item.endNodeId)];
  const outlineNodes = [
    outlineShared[0].startNodeId,
    ...outlineShared.map((item) => item.endNodeId),
  ];
  const sameDirection =
    baseNodes.length === outlineNodes.length &&
    baseNodes.every((nodeId, index) => nodeId === outlineNodes[index]);
  const oppositeDirection =
    baseNodes.length === outlineNodes.length &&
    baseNodes.every(
      (nodeId, index) => nodeId === outlineNodes[outlineNodes.length - 1 - index],
    );
  if (!sameDirection && !oppositeDirection) {
    return { ok: false, reason: "排除轮廓与外环的公共边走向不一致" };
  }

  const complementary = [
    ...rotatedOutline.slice(outlineRun.end + 1),
    ...rotatedOutline.slice(0, outlineRun.start),
  ];
  if (complementary.length === 0) {
    return { ok: false, reason: "排除轮廓没有可替换的边" };
  }
  const spliced = sameDirection ? reverseRefs(complementary) : complementary;
  const first = info(spliced[0]);
  if (!first || first.startNodeId !== baseNodes[0]) {
    return { ok: false, reason: "排除轮廓无法与外环端点衔接" };
  }

  return {
    ok: true,
    parts: [
      [
        ...rotatedBase.slice(0, baseRun.start),
        ...spliced,
        ...rotatedBase.slice(baseRun.end + 1),
      ],
    ],
    holes: [],
    sharedEdgeIds: [...common],
  };
};

/**
 * 有效外环 = 外环减去一条或多条排除轮廓（差集模型）。
 * - 无公共边：该排除区完全内嵌，输出为洞；
 * - 公共边是一段连续子路径：用排除轮廓的另一段替换，得到凹口；
 * - 公共边分成多段：排除区把外环切断，结果拆成多片（parts）。
 */
export const effectiveRingRefs = (
  ring,
  edges,
  { skipStepIds = [], exclusionStepIds = [] } = {},
) => {
  const outer = orderedRingRefs(ring, edges, { skipStepIds });
  if (!outer.ok) return outer;
  const single = (refs, holes = []) => ({
    ok: true,
    refs,
    parts: [refs],
    holes,
    sharedEdgeIds: [],
    orderedStepIds: outer.orderedStepIds,
  });
  if (exclusionStepIds.length === 0) return single(outer.refs);

  const outlines = exclusionOutlines(ring, edges, { exclusionStepIds });
  if (!outlines.ok) {
    return { ok: false, reason: `排除轮廓未闭合：${outlines.reason}` };
  }
  if (outlines.list.length === 0) return single(outer.refs);

  let parts = [outer.refs];
  const holes = [];
  const sharedEdgeIds = [];
  for (const outline of outlines.list) {
    const nextParts = [];
    for (const partRefs of parts) {
      const result = subtractOutline(partRefs, outline.refs, edges);
      if (!result.ok) {
        return {
          ok: false,
          reason: `排除轮廓（${outline.stepIds.join("+")}）${result.reason}`,
        };
      }
      nextParts.push(...result.parts);
      holes.push(...result.holes);
      sharedEdgeIds.push(...result.sharedEdgeIds);
    }
    parts = nextParts;
  }

  return { ok: true, refs: parts[0], parts, holes, sharedEdgeIds, orderedStepIds: outer.orderedStepIds };
};

/** 环诊断：断链、未绑定、重复边、闭合 */
export const ringDiagnostics = (
  ring,
  edges,
  { skipStepIds = [], exclusionStepIds = [] } = {},
) => {
  const edgeMap = edgeMapOf(edges);
  const breaks = [];
  let unboundSteps = 0;
  const seenTraversal = new Set();
  const seenExclusion = new Set();
  const duplicateEdgeIds = [];

  (ring?.steps ?? [])
    .filter((step) => !skipStepIds.includes(step.stepId))
    .forEach((step) => {
      const isExclusion = exclusionStepIds.includes(step.stepId);
      if (!isExclusion && (step.edgeRefs ?? []).length === 0) unboundSteps += 1;
      const seen = isExclusion ? seenExclusion : seenTraversal;
      (step.edgeRefs ?? []).forEach((ref) => {
        if (seen.has(ref.edgeId)) duplicateEdgeIds.push(ref.edgeId);
        seen.add(ref.edgeId);
        const edge = edgeMap.get(ref.edgeId);
        if (!edge) {
          breaks.push({ afterStepId: step.stepId, reason: `边 ${ref.edgeId} 不存在` });
        }
      });
    });

  const traversal = planRingTraversal(ring, edges, { skipStepIds });
  const closed = traversal.ok;
  if (!closed && unboundSteps === 0) {
    breaks.push({ afterStepId: null, reason: traversal.reason });
  }

  let exclusionClosed = null;
  const hasExclusionEdges = (ring?.steps ?? []).some(
    (step) => exclusionStepIds.includes(step.stepId) && (step.edgeRefs ?? []).length > 0,
  );
  if (hasExclusionEdges) {
    const outlines = exclusionOutlines(ring, edges, { exclusionStepIds });
    exclusionClosed = outlines.ok;
    if (!outlines.ok) {
      breaks.push({ afterStepId: null, reason: `排除轮廓：${outlines.reason}` });
    }
  }

  return {
    role: ring?.role ?? null,
    unboundSteps,
    duplicateEdgeIds,
    breaks,
    closed,
    exclusionClosed,
  };
};

const OPERATION_KEY_ORDER = [
  "type",
  "stepId",
  "edgeId",
  "decidedBy",
  "decidedAt",
  "textRef",
];

/** 确定性草稿序列化：固定字段顺序、两空格缩进、末尾换行 */
export const serializeDraft = (draft) => {
  const ordered = {
    draftId: draft.draftId,
    schemaVersion: DRAFT_SCHEMA_VERSION,
    zoneId: draft.zoneId,
    boundaryText: draft.boundaryText,
    status: draft.status,
    createdBy: draft.createdBy,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    rings: (draft.rings ?? []).map((ring) => ({
      role: ring.role,
      appliesToRingId: ring.appliesToRingId ?? null,
      steps: (ring.steps ?? []).map((step) => {
        const entry = { stepId: step.stepId };
        if (step.draftCreated) {
          entry.draftCreated = true;
          entry.side = step.side;
          entry.text = step.text;
          entry.sourceType = step.sourceType ?? "boundaryRuling";
          entry.rulingIds = step.rulingIds ?? [];
        }
        entry.edgeRefs = (step.edgeRefs ?? []).map((ref) => ({
          edgeId: ref.edgeId,
          direction: ref.direction,
        }));
        return entry;
      }),
    })),
    operations: (draft.operations ?? []).map((operation) => {
      const entry = {};
      OPERATION_KEY_ORDER.forEach((key) => {
        if (operation[key] !== undefined) entry[key] = operation[key];
      });
      return entry;
    }),
    rejectReason: draft.rejectReason ?? null,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
};

/** 从编辑器状态导出草稿对象（可直接交给 validateZoneDraft） */
export const draftFromState = (state, overrides = {}) => ({
  draftId: state.draftId,
  schemaVersion: DRAFT_SCHEMA_VERSION,
  zoneId: state.zoneId,
  boundaryText: state.boundaryText,
  status: state.status,
  createdBy: state.createdBy,
  createdAt: state.createdAt,
  updatedAt: state.updatedAt,
  rings: clone(state.rings),
  operations: clone(state.operations),
  rejectReason: state.rejectReason ?? null,
  ...overrides,
});

/** 为环追加/移除洞环（仅当正式数据存在 hole 步骤时可用） */
export const holeSupport = (zoneSpec) => {
  const holes = (zoneSpec?.rings ?? []).filter((ring) => ring.role === "hole");
  return {
    supported: holes.length > 0,
    holes: holes.map((ring) => ({ ringId: ring.ringId, stepCount: (ring.steps ?? []).length })),
  };
};
