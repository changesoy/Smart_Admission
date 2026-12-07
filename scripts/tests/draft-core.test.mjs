import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildUsageIndex,
  buildZoneEdgeChains,
  clearRing,
  clearStep,
  createDraftId,
  createEditorState,
  diffRingMetrics,
  draftFromState,
  edgeAvailability,
  expandRefsToCoordinates,
  findCandidatePaths,
  findReuseOptions,
  findSelfIntersections,
  flattenRingRefs,
  holeSupport,
  nextDraftSequence,
  nodeMapOf,
  planRingOrientation,
  redo,
  reverseEdge,
  reverseStep,
  ringDiagnostics,
  ringMetrics,
  selectEdge,
  serializeDraft,
  undo,
  unselectEdge,
} from "../lib/draft-core.mjs";
import { validateZoneDraft } from "../lib/zone-draft-schema.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE = path.join(ROOT, "scripts/fixtures/network-generator/minimal");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf-8"));

const nodes = readJson(path.join(FIXTURE, "expected_network_nodes.json")).nodes;
const edges = readJson(path.join(FIXTURE, "expected_network_edges.json")).edges;
const features = readJson(path.join(FIXTURE, "boundary_features.geojson"));
const featureMap = new Map(
  features.features.map((feature) => [feature.properties.featureId, feature]),
);

const mockZoneSpec = () => ({
  zoneId: "zone_900",
  zoneName: "测试学区",
  schoolId: "school_test",
  boundaryText: "东至测试东界，南至测试南界，西至测试西界，北至测试北界。",
  rings: [
    {
      ringId: "zr_900001",
      role: "outer",
      steps: [
        { stepId: "zs_9000001", side: "南", text: "南至测试南界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
        { stepId: "zs_9000002", side: "东", text: "东至测试东界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
        { stepId: "zs_9000003", side: "北", text: "北至测试北界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
        { stepId: "zs_9000004", side: "西", text: "西至测试西界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
      ],
    },
  ],
});

const selectionPlan = [
  { ringIndex: 0, stepId: "zs_9000001", edgeId: "be_0000001" },
  { ringIndex: 0, stepId: "zs_9000001", edgeId: "be_0000002" },
  { ringIndex: 0, stepId: "zs_9000002", edgeId: "be_0000003" },
  { ringIndex: 0, stepId: "zs_9000003", edgeId: "be_0000004" },
  { ringIndex: 0, stepId: "zs_9000004", edgeId: "be_0000005" },
];

const selectAll = (state) => {
  selectionPlan.forEach((selection) => {
    const result = selectEdge(state, { edges, nodes }, {
      ...selection,
      decidedBy: "用户",
      decidedAt: "2026-11-17",
    });
    assert.equal(result.ok, true, result.error);
  });
};

test("不可用边被显式拒绝：退役、不可作边界、非连通节点", () => {
  const nodeMap = nodeMapOf(nodes);
  assert.equal(
    edgeAvailability(edges.find((edge) => edge.edgeId === "be_0000008"), nodeMap).selectable,
    false,
  );
  assert.equal(
    edgeAvailability({ ...edges[0], lifecycle: "retired" }, nodeMap).selectable,
    false,
  );
  assert.equal(
    edgeAvailability(
      { ...edges[0], fromNodeId: "bn_000006" },
      nodeMap,
    ).selectable,
    false,
  );
});

test("候选路径：唯一解、多解、无解都原样返回", () => {
  const unique = findCandidatePaths({
    fromNodeId: "bn_000007",
    toNodeId: "bn_000008",
    edges,
    nodes,
  });
  assert.equal(unique.paths.length, 1);
  assert.equal(unique.reason, null);
  assert.deepEqual(
    unique.paths[0].edgeRefs.map((ref) => ref.edgeId),
    ["be_0000006", "be_0000007"],
  );

  const multiple = findCandidatePaths({
    fromNodeId: "bn_000001",
    toNodeId: "bn_000003",
    edges,
    nodes,
  });
  assert.ok(multiple.paths.length >= 2, "矩形两角之间应有多条候选路径");

  const none = findCandidatePaths({
    fromNodeId: "bn_000009",
    toNodeId: "bn_000001",
    edges,
    nodes,
  });
  assert.equal(none.paths.length, 0);
  assert.ok(none.reason);
});

test("候选路径按长度优先，长支路不会吞掉邻近直连通路", () => {
  const chain = Array.from({ length: 8 }, (_, index) => ({
    nodeId: `bn_t${index}`,
    connectionType: "connected",
    lifecycle: "active",
  }));
  const makeEdge = (edgeId, fromNodeId, toNodeId, lengthM) => ({
    edgeId,
    fromNodeId,
    toNodeId,
    lifecycle: "active",
    boundaryEligible: true,
    featureId: `bf_${edgeId}`,
    lengthM,
  });
  const longBranch = [
    ["be_a0", "bn_t0", "bn_t3"],
    ["be_a1", "bn_t3", "bn_t4"],
    ["be_a2", "bn_t4", "bn_t5"],
    ["be_a3", "bn_t5", "bn_t6"],
    ["be_a4", "bn_t6", "bn_t7"],
    ["be_a5", "bn_t7", "bn_t2"],
  ].map(([edgeId, from, to]) => makeEdge(edgeId, from, to, 50));
  const direct = [
    makeEdge("be_b0", "bn_t0", "bn_t1", 100),
    makeEdge("be_b1", "bn_t1", "bn_t2", 100),
  ];

  const result = findCandidatePaths({
    fromNodeId: "bn_t0",
    toNodeId: "bn_t2",
    edges: [...longBranch, ...direct],
    nodes: chain,
    maxDepth: 5,
  });

  assert.equal(result.paths.length, 1);
  assert.deepEqual(
    result.paths[0].edgeRefs.map((ref) => ref.edgeId),
    ["be_b0", "be_b1"],
  );
  assert.equal(result.truncated, true);
});

test("候选路径按总长度升序返回", () => {
  const nodes = ["bn_s0", "bn_s1", "bn_s2", "bn_s3"].map((nodeId) => ({
    nodeId,
    connectionType: "connected",
    lifecycle: "active",
  }));
  const edge = (edgeId, fromNodeId, toNodeId, lengthM) => ({
    edgeId,
    fromNodeId,
    toNodeId,
    lifecycle: "active",
    boundaryEligible: true,
    featureId: `bf_${edgeId}`,
    lengthM,
  });
  const edges = [
    edge("be_d0", "bn_s0", "bn_s2", 900),
    edge("be_d1", "bn_s2", "bn_s3", 900),
    edge("be_c0", "bn_s0", "bn_s1", 100),
    edge("be_c1", "bn_s1", "bn_s3", 100),
  ];

  const result = findCandidatePaths({
    fromNodeId: "bn_s0",
    toNodeId: "bn_s3",
    edges,
    nodes,
  });

  assert.equal(result.paths.length, 2);
  assert.deepEqual(
    result.paths.map((path) => path.lengthM),
    [200, 1800],
  );
});

test("nonConnectingCrossing 节点不参与路径", () => {
  // bn_000009 与 bn_000010 之间唯一的边属于不可作边界的要素
  const ineligible = findCandidatePaths({
    fromNodeId: "bn_000009",
    toNodeId: "bn_000010",
    edges,
    nodes,
  });
  assert.equal(ineligible.paths.length, 0);

  const forbidden = findCandidatePaths({
    fromNodeId: "bn_000006",
    toNodeId: "bn_000007",
    edges,
    nodes,
  });
  assert.equal(forbidden.paths.length, 0);
});

test("共用边索引与连续共边复用链", () => {
  const zoneSpecs = {
    schemaVersion: 2,
    zones: [
      {
        zoneId: "zone_006",
        zoneName: "测试共用学区",
        rings: [
          {
            ringId: "zr_000002",
            role: "outer",
            steps: [
              {
                stepId: "zs_0000009",
                edgeRefs: [
                  { edgeId: "be_0000003", direction: "forward" },
                  { edgeId: "be_0000004", direction: "forward" },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const usage = buildUsageIndex(zoneSpecs);
  assert.equal(usage.get("be_0000003")[0].zoneId, "zone_006");
  assert.equal(usage.get("be_0000003")[0].direction, "forward");

  const chains = buildZoneEdgeChains(zoneSpecs, edges);
  assert.equal(chains.length, 1);
  assert.equal(chains[0].contiguous, true);
  assert.deepEqual(chains[0].nodeIds, ["bn_000003", "bn_000004", "bn_000005"]);

  const reuse = findReuseOptions({
    zoneSpecs,
    edges,
    excludeZoneId: "zone_031",
    atNodeId: "bn_000004",
  });
  assert.equal(reuse.length, 1);
});

test("点选闭合环、导出确定性草稿并通过 D01–D17 校验", () => {
  const zoneSpec = mockZoneSpec();
  const state = createEditorState({
    zoneSpec,
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  selectAll(state);

  const diagnostics = ringDiagnostics(state.rings[0], edges);
  assert.equal(diagnostics.closed, true);
  assert.equal(diagnostics.unboundSteps, 0);
  assert.deepEqual(diagnostics.breaks, []);

  const draft = draftFromState(state, { status: "readyForReview" });
  const validation = validateZoneDraft(draft, { zoneSpec, nodes, edges });
  assert.deepEqual(validation.errors, []);

  const text = serializeDraft(draft);
  assert.equal(text.includes("coordinates"), false);
  assert.equal(text.includes("117.1"), false);

  const second = createEditorState({
    zoneSpec,
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  selectionPlan.forEach((selection) => {
    selectEdge(second, { edges, nodes }, {
      ...selection,
      decidedBy: "用户",
      decidedAt: "2026-11-17",
    });
  });
  assert.equal(
    serializeDraft(draftFromState(second, { status: "readyForReview" })),
    text,
  );
});

test("断链、重复边和不可用边都阻断选择", () => {
  const state = createEditorState({
    zoneSpec: mockZoneSpec(),
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  const first = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000001",
    edgeId: "be_0000001",
    decidedBy: "用户",
  });
  assert.equal(first.ok, true);

  const broken = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000001",
    edgeId: "be_0000003",
    decidedBy: "用户",
  });
  assert.equal(broken.ok, false);
  assert.match(broken.error, /断链/);

  const duplicate = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000001",
    edgeId: "be_0000001",
    decidedBy: "用户",
  });
  assert.equal(duplicate.ok, false);

  const unavailable = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000001",
    edgeId: "be_0000008",
    decidedBy: "用户",
  });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error, /不可作为学区边界/);
});

test("跨步骤绑定不再按正式顺序阻断，可先绑任意步骤", () => {
  const state = createEditorState({
    zoneSpec: mockZoneSpec(),
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  const tail = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000004",
    edgeId: "be_0000005",
    decidedBy: "用户",
  });
  assert.equal(tail.ok, true, tail.error);

  const skipped = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000002",
    edgeId: "be_0000003",
    decidedBy: "用户",
  });
  assert.equal(skipped.ok, true, skipped.error);
});

test("整环反向绑定后，自动定向恢复正式步骤顺序并闭合", () => {
  const state = createEditorState({
    zoneSpec: mockZoneSpec(),
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  selectAll(state);
  state.rings[0].steps.forEach((step) => {
    reverseStep(state, {
      ringIndex: 0,
      stepId: step.stepId,
      decidedBy: "用户",
      decidedAt: "2026-11-17",
    });
  });
  assert.equal(ringDiagnostics(state.rings[0], edges).closed, false);

  const plan = planRingOrientation(state.rings[0], edges);
  assert.equal(plan.ok, true, plan.reason);
  assert.deepEqual(
    plan.reversedStepIds.slice().sort(),
    ["zs_9000001", "zs_9000002", "zs_9000003", "zs_9000004"],
  );
  plan.reversedStepIds.forEach((stepId) => {
    reverseStep(state, {
      ringIndex: 0,
      stepId,
      decidedBy: "用户",
      decidedAt: "2026-11-17",
    });
  });
  assert.equal(ringDiagnostics(state.rings[0], edges).closed, true);
});

test("顺时针先北后东再南不再断链，自动定向恢复闭合", () => {
  const quadNodes = [
    { nodeId: "bn_A", connectionType: "connected", lifecycle: "active" },
    { nodeId: "bn_B", connectionType: "connected", lifecycle: "active" },
    { nodeId: "bn_C", connectionType: "connected", lifecycle: "active" },
    { nodeId: "bn_D", connectionType: "connected", lifecycle: "active" },
    { nodeId: "bn_M", connectionType: "connected", lifecycle: "active" },
    { nodeId: "bn_N", connectionType: "connected", lifecycle: "active" },
  ];
  const quadEdges = [
    { edgeId: "be_N1", fromNodeId: "bn_A", toNodeId: "bn_M", lifecycle: "active", boundaryEligible: true },
    { edgeId: "be_N2", fromNodeId: "bn_M", toNodeId: "bn_B", lifecycle: "active", boundaryEligible: true },
    { edgeId: "be_E", fromNodeId: "bn_B", toNodeId: "bn_D", lifecycle: "active", boundaryEligible: true },
    { edgeId: "be_S1", fromNodeId: "bn_D", toNodeId: "bn_N", lifecycle: "active", boundaryEligible: true },
    { edgeId: "be_S2", fromNodeId: "bn_N", toNodeId: "bn_C", lifecycle: "active", boundaryEligible: true },
    { edgeId: "be_W", fromNodeId: "bn_C", toNodeId: "bn_A", lifecycle: "active", boundaryEligible: true },
  ];
  const zoneSpec = {
    zoneId: "zone_901",
    zoneName: "顺时针测试学区",
    schoolId: "school_test",
    boundaryText: "北至北界，西至西界，南至南界，东至东界。",
    rings: [
      {
        ringId: "zr_901001",
        role: "outer",
        steps: [
          { stepId: "zs_901001", side: "北", text: "北至北界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
          { stepId: "zs_901002", side: "西", text: "西至西界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
          { stepId: "zs_901003", side: "南", text: "南至南界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
          { stepId: "zs_901004", side: "东", text: "东至东界", sourceType: "officialText", rulingIds: [], edgeRefs: [] },
          { stepId: "zs_901005", side: "说明", text: "说明", sourceType: "boundaryRuling", rulingIds: [], edgeRefs: [] },
        ],
      },
    ],
  };
  const state = createEditorState({
    zoneSpec,
    draftId: "draft_zone_901_20261207_01",
    date: "2026-12-07",
  });
  const pick = (stepId, edgeId) => {
    const result = selectEdge(state, { edges: quadEdges, nodes: quadNodes }, {
      ringIndex: 0,
      stepId,
      edgeId,
      decidedBy: "用户",
      decidedAt: "2026-12-07",
      skipStepIds: ["zs_901005"],
    });
    assert.equal(result.ok, true, `${stepId} ${edgeId}: ${result.error}`);
  };
  pick("zs_901001", "be_N1");
  pick("zs_901001", "be_N2");
  pick("zs_901004", "be_E");
  pick("zs_901003", "be_S1");
  pick("zs_901003", "be_S2");
  pick("zs_901002", "be_W");

  const plan = planRingOrientation(state.rings[0], quadEdges, {
    skipStepIds: ["zs_901005"],
  });
  assert.equal(plan.ok, true, plan.reason);
  plan.reversedStepIds.forEach((stepId) => {
    reverseStep(state, {
      ringIndex: 0,
      stepId,
      decidedBy: "用户",
      decidedAt: "2026-12-07",
    });
  });
  assert.equal(ringDiagnostics(state.rings[0], quadEdges).closed, true);
});

test("说明步骤模型不允许绑定边", () => {
  const state = createEditorState({
    zoneSpec: {
      ...mockZoneSpec(),
      rings: [
        {
          ...mockZoneSpec().rings[0],
          steps: [
            ...mockZoneSpec().rings[0].steps,
            { stepId: "zs_9000005", side: "说明", text: "说明", sourceType: "boundaryRuling", rulingIds: [], edgeRefs: [] },
          ],
        },
      ],
    },
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  const result = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000005",
    edgeId: "be_0000001",
    decidedBy: "用户",
    skipStepIds: ["zs_9000005"],
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /说明步骤/);
});

test("同一步骤内先点后段边会自动前置", () => {
  const state = createEditorState({
    zoneSpec: mockZoneSpec(),
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  const first = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000001",
    edgeId: "be_0000002",
    decidedBy: "用户",
  });
  assert.equal(first.ok, true, first.error);
  const second = selectEdge(state, { edges, nodes }, {
    ringIndex: 0,
    stepId: "zs_9000001",
    edgeId: "be_0000001",
    decidedBy: "用户",
  });
  assert.equal(second.ok, true, second.error);
  assert.deepEqual(
    state.rings[0].steps[0].edgeRefs.map((ref) => ref.edgeId),
    ["be_0000001", "be_0000002"],
  );
});

test("取消、反向、清空、撤销与重做保持一致性", () => {
  const state = createEditorState({
    zoneSpec: mockZoneSpec(),
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  selectAll(state);
  const beforeRefs = JSON.stringify(state.rings[0].steps);

  const undoResult = undo(state, { decidedBy: "用户", decidedAt: "2026-11-17" });
  assert.equal(undoResult.ok, true);
  assert.equal(state.rings[0].steps[3].edgeRefs.length, 0);
  assert.equal(state.operations[state.operations.length - 1].type, "unselectEdge");

  const redoResult = redo(state, { decidedBy: "用户", decidedAt: "2026-11-17" });
  assert.equal(redoResult.ok, true);
  assert.equal(JSON.stringify(state.rings[0].steps), beforeRefs);

  const reversed = reverseEdge(state, {
    ringIndex: 0,
    stepId: "zs_9000004",
    edgeId: "be_0000005",
    decidedBy: "用户",
  });
  assert.equal(reversed.ok, true);
  assert.equal(state.rings[0].steps[3].edgeRefs[0].direction, "reverse");
  assert.equal(ringDiagnostics(state.rings[0], edges).closed, false);

  assert.equal(
    reverseEdge(state, {
      ringIndex: 0,
      stepId: "zs_9000004",
      edgeId: "be_0000005",
      decidedBy: "用户",
    }).ok,
    true,
  );
  assert.equal(ringDiagnostics(state.rings[0], edges).closed, true);

  assert.equal(
    unselectEdge(state, {
      ringIndex: 0,
      stepId: "zs_9000001",
      edgeId: "be_0000002",
      decidedBy: "用户",
    }).ok,
    true,
  );
  assert.equal(state.rings[0].steps[0].edgeRefs.length, 1);

  assert.equal(clearStep(state, { ringIndex: 0, stepId: "zs_9000002", decidedBy: "用户" }).ok, true);
  assert.equal(state.rings[0].steps[1].edgeRefs.length, 0);

  assert.equal(clearRing(state, { ringIndex: 0, decidedBy: "用户" }).ok, true);
  assert.equal(flattenRingRefs(state.rings[0]).length, 0);
});

test("从已有草稿恢复编辑器状态", () => {
  const zoneSpec = mockZoneSpec();
  const state = createEditorState({
    zoneSpec,
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  selectAll(state);
  const draft = draftFromState(state, { status: "editing" });
  const restored = createEditorState({ zoneSpec, draft });
  assert.deepEqual(restored.rings, draft.rings);
  assert.deepEqual(restored.operations, draft.operations);
});

test("草稿 ID 序号递增", () => {
  assert.equal(
    createDraftId({ zoneId: "zone_006", date: "2026-11-17", sequence: 3 }),
    "draft_zone_006_20261117_03",
  );
  assert.equal(
    nextDraftSequence(["draft_zone_006_20261117_01", "draft_zone_006_20261117_03"], {
      zoneId: "zone_006",
      date: "2026-11-17",
    }),
    4,
  );
});

test("洞环支持依据正式步骤判定，并带 appliesToRingId", () => {
  const base = mockZoneSpec();
  assert.equal(holeSupport(base).supported, false);

  const withHole = {
    ...base,
    rings: [
      base.rings[0],
      {
        ringId: "zr_900002",
        role: "hole",
        appliesToRingId: "zr_900001",
        steps: [
          { stepId: "zs_9000010", side: "排除", text: "不含某区域", sourceType: "boundaryRuling", rulingIds: [], edgeRefs: [] },
          { stepId: "zs_9000011", side: "说明", text: "某区域南界", sourceType: "boundaryRuling", rulingIds: [], edgeRefs: [] },
          { stepId: "zs_9000012", side: "说明", text: "某区域西界", sourceType: "boundaryRuling", rulingIds: [], edgeRefs: [] },
        ],
      },
    ],
  };
  assert.equal(holeSupport(withHole).supported, true);
  const state = createEditorState({
    zoneSpec: withHole,
    draftId: "draft_zone_900_20261117_01",
    date: "2026-11-17",
  });
  assert.equal(state.rings[1].role, "hole");
  assert.equal(state.rings[1].appliesToRingId, "zr_900001");
});

test("派生环坐标、面积、方向和差异报告", () => {
  const refs = [
    { edgeId: "be_0000001", direction: "forward" },
    { edgeId: "be_0000002", direction: "forward" },
    { edgeId: "be_0000003", direction: "forward" },
    { edgeId: "be_0000004", direction: "forward" },
    { edgeId: "be_0000005", direction: "forward" },
  ];
  const coordinates = expandRefsToCoordinates(refs, edges, featureMap);
  assert.equal(coordinates.length, 7);
  assert.deepEqual(coordinates[0], coordinates[coordinates.length - 1]);

  const metrics = ringMetrics(coordinates);
  assert.equal(metrics.orientation, "ccw");
  assert.ok(metrics.areaM2 > 0);
  assert.equal(metrics.vertexCount, 7);

  const diff = diffRingMetrics(metrics, metrics);
  assert.equal(diff.areaM2Delta, 0);
  assert.equal(diff.centroidDistanceM, 0);
  assert.equal(diff.vertexCountDelta, 0);
});

test("派生环自交检测", () => {
  const bowtie = [
    [117.1, 36.1],
    [117.2, 36.2],
    [117.2, 36.1],
    [117.1, 36.2],
    [117.1, 36.1],
  ];
  assert.ok(findSelfIntersections(bowtie).length > 0);
  const square = [
    [117.1, 36.1],
    [117.2, 36.1],
    [117.2, 36.2],
    [117.1, 36.2],
    [117.1, 36.1],
  ];
  assert.deepEqual(findSelfIntersections(square), []);
});
