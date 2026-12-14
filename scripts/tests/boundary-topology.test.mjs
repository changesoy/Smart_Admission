import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildBoundaryTopologyPlan,
  mergeConnectionDecisions,
} from "../lib/boundary-topology.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const feature = (featureId, name, coordinates, featureType = "road") => ({
  type: "Feature",
  properties: {
    featureId,
    canonicalName: name,
    featureType,
    lifecycle: "active",
    importance: "normal",
  },
  geometry: { type: "LineString", coordinates },
});

test("线段交叉自动插点并生成 connected 裁定", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "横路", [[117, 36], [117.002, 36]]),
      feature("bf_000002", "竖路", [[117.001, 35.999], [117.001, 36.001]]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.equal(result.report.segmentCrossingsInserted, 1);
  assert.equal(result.report.acceptedIntersections, 1);
  assert.equal(result.decisions.decisions[0].connectionType, "connected");
  assert.deepEqual(result.features.features[0].geometry.coordinates[1], [117.001, 36]);
});

test("共享同一边界且过近的两个交点只保留一个 anchor", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "横路", [[117, 36], [117.0001, 36], [117.001, 36]]),
      feature("bf_000002", "测试河", [[117, 35.999], [117, 36], [117, 36.001]], "river"),
      feature("bf_000003", "测试河东路", [[117.0001, 35.999], [117.0001, 36], [117.0001, 36.001]]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 30 });
  assert.equal(result.report.anchorGroups.length, 1);
  assert.equal(result.report.suppressedIntersections, 1);
  assert.equal(result.report.acceptedIntersections, 1);
  assert.equal(result.report.anchorGroups[0].anchorReason, "河优先于河畔路");
});

test("MultiLineString 的多个 part 在同一交点都被保留", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "主路", [[117, 36], [117.002, 36]]),
      {
        type: "Feature",
        properties: {
          featureId: "bf_000002",
          canonicalName: "双分支路",
          featureType: "road",
          lifecycle: "active",
          importance: "normal",
        },
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [
              [117.0008, 35.9995],
              [117.0012, 36.0005],
            ],
            [
              [117.0008, 36.0005],
              [117.0012, 35.9995],
            ],
          ],
        },
      },
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  const decision = result.decisions.decisions.find(
    (item) =>
      item.placements.some(
        (placement) => placement.featureId === "bf_000002" && placement.partIndex === 0,
      ) &&
      item.placements.some(
        (placement) => placement.featureId === "bf_000002" && placement.partIndex === 1,
      ),
  );
  assert.ok(decision, "同一要素的两个 part 应写入同一个节点裁定");
  assert.ok(
    decision.placements.some((placement) => placement.featureId === "bf_000001"),
    "主路也应参与该交点裁定",
  );
});

test("平行邻线互相吸附时记录边界带归一审计", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "测试河", [[117, 36], [117.002, 36]], "river"),
      feature("bf_000002", "测试河东路", [
        [117, 36.000005],
        [117.002, 36.000005],
      ]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  const merges = result.report.geometryReport.parallelBoundaryMerges;
  assert.equal(merges.length, 1);
  assert.deepEqual(merges[0].featureIds, ["bf_000001", "bf_000002"]);
  assert.ok(merges[0].maxGapM > 0 && merges[0].maxGapM <= 10);
});

test("垂直端到端连接不计入平行边界带归一", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "横路", [[117, 36], [117.001, 36]]),
      feature("bf_000002", "竖路", [[117.001, 36], [117.001, 36.001]]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.equal(result.report.geometryReport.parallelBoundaryMerges.length, 0);
  assert.equal(result.decisions.decisions.length, 1);
});

test("同一要素自交只进入审计，不自动建节点", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "蝴蝶结", [
        [117, 36],
        [117.01, 36.01],
        [117, 36.01],
        [117.01, 36],
      ]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.equal(result.decisions.decisions.length, 0);
  assert.equal(result.report.sourceGeometryAudits.selfIntersections.length, 1);
  assert.equal(
    result.report.sourceGeometryAudits.selfIntersections[0].featureId,
    "bf_000001",
  );
});

test("同要素尖刺只记一次触点审计", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "尖刺河", [
        [117, 36],
        [117.001, 36],
        [117.0012, 36.0002],
        [117.001, 36],
        [117.002, 36],
      ]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  const audits = result.report.sourceGeometryAudits.selfIntersections;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].kind, "backtrack");
});

test("简单闭合环不计为自触碰", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "闭合环", [
        [117, 36],
        [117.01, 36],
        [117.01, 36.01],
        [117, 36.01],
        [117, 36],
      ]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.deepEqual(result.report.sourceGeometryAudits.selfIntersections, []);
});

test("同要素折返进入自重叠审计", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "折返线", [
        [117, 36],
        [117.001, 36],
        [117, 36],
      ]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  const audits = result.report.sourceGeometryAudits.selfIntersections;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].kind, "backtrack");
  assert.ok(audits[0].overlapM > 0);
});

test("短共线重叠进入 unresolved 报告", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "甲线", [[117, 36], [117.00002, 36]]),
      feature("bf_000002", "乙线", [[117.000005, 36], [117.000025, 36]]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.equal(result.report.unresolved.collinearOverlap, 1);
});

test("已有人工裁定优先于自动裁定并保持 ID", () => {
  const generated = {
    schemaVersion: 1,
    decisions: [
      {
        decisionId: "ncd_000001",
        connectionType: "connected",
        placements: [
          { featureId: "bf_000001", partIndex: 0, vertexIndex: 1 },
          { featureId: "bf_000002", partIndex: 0, vertexIndex: 1 },
        ],
        rulingIds: [],
        note: "边界几何交点自动连通；规则版本 1",
      },
    ],
  };
  const existing = {
    schemaVersion: 1,
    decisions: [
      {
        decisionId: "ncd_000007",
        connectionType: "nonConnectingCrossing",
        placements: structuredClone(generated.decisions[0].placements),
        rulingIds: [],
        note: "人工确认不连通",
      },
    ],
  };
  const merged = mergeConnectionDecisions({
    generated,
    existing,
    placementRemap: { schemaVersion: 1, placements: [] },
  });
  assert.equal(merged.decisions.length, 1);
  assert.equal(merged.decisions[0].decisionId, "ncd_000007");
  assert.equal(merged.decisions[0].connectionType, "nonConnectingCrossing");
});

test("MultiLineString 共享端点只进入审计", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {
          featureId: "bf_000001",
          canonicalName: "分段路",
          featureType: "road",
          lifecycle: "active",
          importance: "normal",
        },
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [
              [117, 36],
              [117.005, 36],
            ],
            [
              [117.005, 36],
              [117.005, 36.01],
            ],
          ],
        },
      },
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.equal(result.decisions.decisions.length, 0);
  assert.equal(result.report.sourceGeometryAudits.sharedPartEndpoints.length, 1);
  assert.deepEqual(
    result.report.sourceGeometryAudits.sharedPartEndpoints[0].parts,
    [0, 1],
  );
});

test("超出吸附容差的端点缺口只报告，不计入边界带归一", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "甲路", [[117, 36], [117.01, 36]]),
      feature("bf_000002", "乙路", [
        [117.01, 36.00005],
        [117.01, 36.01],
      ]),
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.equal(result.decisions.decisions.length, 0);
  assert.equal(result.report.geometryReport.parallelBoundaryMerges.length, 0);
  assert.equal(result.report.unresolved.nearMiss, 1);
});

test("退役要素不参与几何计算，也不改写 active 坐标", () => {
  const encoded = feature("bf_000002", "退役竖路", [
    [117.001, 35.999],
    [117.001, 36],
    [117.001, 36.001],
  ]);
  encoded.properties.lifecycle = "retired";
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "横路", [[117, 36], [117.002, 36]]),
      encoded,
    ],
  };
  const result = buildBoundaryTopologyPlan({ features, anchorRadiusMeters: 10 });
  assert.deepEqual(result.features.features[0].geometry.coordinates, [
    [117, 36],
    [117.002, 36],
  ]);
  assert.deepEqual(result.features.features[1].geometry.coordinates, [
    [117.001, 35.999],
    [117.001, 36],
    [117.001, 36.001],
  ]);
  assert.equal(result.decisions.decisions.length, 0);
});

test("相同输入重复执行保持结果深相等", () => {
  const features = {
    type: "FeatureCollection",
    features: [
      feature("bf_000001", "甲", [[117, 36], [117.002, 36]]),
      feature("bf_000002", "乙", [[117.001, 35.999], [117.001, 36.001]]),
    ],
  };
  const generatedAt = "2026-01-01T00:00:00.000Z";
  const first = buildBoundaryTopologyPlan({ features, generatedAt });
  const second = buildBoundaryTopologyPlan({ features, generatedAt });
  assert.deepEqual(second.features, first.features);
  assert.deepEqual(second.decisions, first.decisions);
  assert.deepEqual(second.report, first.report);
});

test("真实边界数据保持冻结的交点与 anchor 基线", () => {
  const features = JSON.parse(
    fs.readFileSync(path.join(ROOT, "data/boundary_features.v2.geojson"), "utf8"),
  );
  const result = buildBoundaryTopologyPlan({ features });
  assert.equal(result.report.generatedIntersections, 335);
  assert.equal(result.report.anchorGroups.length, 10);
  assert.equal(result.report.suppressedIntersections, 12);
  assert.equal(result.report.acceptedIntersections, 323);
  assert.equal(result.report.unresolved.nearMiss, 109);
  assert.equal(result.report.unresolved.collinearOverlap, 7);
  assert.equal(result.report.unresolved.segmentCrossing, 0);
});
