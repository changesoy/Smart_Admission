/**
 * render.js - 渲染服务
 *
 * ⚠️ 修改前必读: CONTRIBUTING.md
 *
 * 功能: 负责所有 DOM 渲染,包括统计卡片、查询结果面板、错误状态和网站说明。
 *       其他模块通过 `import RenderService from "./render.js"` 调用渲染方法。
 *
 * 关键接口:
 *   renderStats(data)           - 渲染顶部4张统计卡片(学区/学校/政策/FAQ数量)
 *   renderResult(ctx)           - 渲染学区查询结果,按学段分组展示(小学学区/初中学区)
 *   renderNoMatch()             - 渲染"未匹配学区"提示
 *   renderDefaultResultTip()    - 渲染默认引导提示
 *   renderError(message)        - 渲染加载错误状态
 *   setBoundaryNotice()         - 渲染网站说明与状态标签含义
 *   dataStatusBadge(status)     - 资料核验状态标签
 *   accuracyBadge(accuracy)     - 边界精度状态标签
 *   safeText(value)             - XSS 安全的文本转义工具
 *
 * 数据格式:
 *   ctx = { zonesByStage: { primary:[Feature], middle:[Feature] }, schools: Array,
 *           policies: Array, zonesHistory: Array }
 *   zonesByStage 中的 Feature 为 GeoJSON Feature(含 stage/schoolId/policyIds 等属性)
 */
import AppConfig from "./config.js";

const RenderService = (() => {
  /** 渲染顶部统计卡片,从 data 中提取学区/学校/政策/FAQ 数量 */
  const renderStats = (data) => {
    const row = document.getElementById("statsRow");
    if (!row) return;

    const stats = [
      {
        icon: "bi-geo-alt-fill",
        label: "学区",
        number:
          data.zones && data.zones.features ? data.zones.features.length : 0,
      },
      {
        icon: "bi-building",
        label: "学校",
        number: (data.schools || []).length,
      },
      {
        icon: "bi-file-earmark-text-fill",
        label: "招生政策",
        number: (data.policies || []).length,
      },
      {
        icon: "bi-question-circle-fill",
        label: "常见问题",
        number: (data.faq || []).length,
      },
    ];

    let html = "";
    stats.forEach((s) => {
      html +=
        `<div class="col-6 col-md-3">` +
        `<div class="stat-card">` +
        `<div class="stat-icon"><i class="bi ${s.icon}"></i></div>` +
        `<div class="stat-number">${s.number}</div>` +
        `<div class="stat-label">${s.label}</div>` +
        `</div>` +
        `</div>`;
    });
    row.innerHTML = html;
  };

  /** 渲染默认引导提示(点击地图查询) */
  const renderDefaultResultTip = () => {
    const panel = document.getElementById("resultPanel");
    if (!panel) return;
    panel.innerHTML =
      `<div class="result-tip">` +
      `<i class="bi bi-cursor-fill"></i>` +
      `<div>${AppConfig.texts.defaultResultTip}</div>` +
      `</div>`;
  };

  /** 渲染"未匹配学区"提示 */
  const renderNoMatch = () => {
    const panel = document.getElementById("resultPanel");
    if (!panel) return;
    panel.innerHTML =
      `<div class="result-tip">` +
      `<i class="bi bi-question-diamond-fill"></i>` +
      `<div>${AppConfig.texts.noMatchTip}</div>` +
      `</div>`;
  };

  /** XSS 安全文本转义:将特殊字符转为 HTML 实体,防止注入 */
  const safeText = (value) => {
    if (value === undefined || value === null || value === "") return "—";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  };

  /** URL 安全校验:仅允许 http/https/相对路径/锚点,其余返回 # */
  const safeUrl = (value) => {
    if (!value) return "";
    const url = String(value).trim();
    if (
      url.startsWith("http://") ||
      url.startsWith("https://") ||
      url.startsWith("./") ||
      url.startsWith("/") ||
      url.startsWith("#")
    ) {
      return url;
    }
    return "#";
  };

  /** 学段分组的面板标题 */
  const STAGE_LABELS = { primary: "小学学区", middle: "初中学区" };

  /** 逐边来源表的来源三态标签 */
  const SOURCE_BADGES = {
    text: { label: "原文点名", cls: "text-bg-success" },
    "ring-snap": { label: "按环推定", cls: "text-bg-info" },
    legacy: { label: "待补线", cls: "text-bg-secondary" },
  };

  /** 资料核验状态:用于在结果中直接区分官方来源、已核验与待核验内容 */
  const DATA_STATUS_BADGES = {
    official: { label: "官方来源", cls: "text-bg-success" },
    verified: { label: "已核验", cls: "text-bg-success" },
    estimated: { label: "待核验", cls: "text-bg-warning" },
    disputed: { label: "有争议", cls: "text-bg-danger" },
  };

  /** 边界精度状态:说明几何是人工绘制、按边界派生还是实测 */
  const ACCURACY_BADGES = {
    manualApproximation: { label: "人工绘制", cls: "text-bg-warning" },
    "boundary-derived": { label: "边界派生", cls: "text-bg-info" },
    surveyed: { label: "实测边界", cls: "text-bg-success" },
  };

  /** 根据状态字典生成标签,未知状态不渲染 */
  const renderBadge = (badges, key) => {
    const badge = badges[key];
    return badge
      ? `<span class="badge ${badge.cls}">${badge.label}</span>`
      : "";
  };

  /** 资料核验状态标签 */
  const dataStatusBadge = (status) => renderBadge(DATA_STATUS_BADGES, status);

  /** 边界精度状态标签 */
  const accuracyBadge = (accuracy) => renderBadge(ACCURACY_BADGES, accuracy);

  /** 渲染单个学区的详情块:学区名+招生范围+对应学校+关联政策+历年调整记录 */
  const renderZoneBlock = (feature, ctx) => {
    const props = feature.properties;

    const school = (ctx.schools || []).find(
      (s) => s.schoolId === props.schoolId,
    );

    const policyIds = props.policyIds || [];
    const relatedPolicies = (ctx.policies || []).filter((p) =>
      policyIds.includes(p.policyId),
    );

    const historyEntry = (ctx.zonesHistory || []).find(
      (h) => h.zoneId === props.zoneId,
    );
    const history = historyEntry ? historyEntry.history || [] : [];

    let displayName = props.zoneName || "";
    displayName = displayName.replace(/学区$/, "");

    let html = "";
    html += `<div class="result-zone-name"><i class="bi bi-bookmark-fill text-warning"></i> ${safeText(displayName)}</div>`;
    html += `<div class="result-meta">`;
    if (props.sourceName) {
      html += `<span class="result-meta-item"><i class="bi bi-journal-text"></i>${safeText(props.sourceName)}</span>`;
    }
    if (props.year) {
      html += `<span class="result-meta-item">${safeText(props.year)}年</span>`;
    }
    html += dataStatusBadge(props.dataStatus);
    html += accuracyBadge(props.geometryAccuracy);
    html += `</div>`;

    html += `<div class="result-section-title">招生范围说明</div>`;
    html += `<div class="small">${safeText(props.description)}</div>`;

    // 逐边来源与裁定只覆盖已抽取的试点学区,没有就整块不渲染
    const specZones = (ctx.zoneSpecs && ctx.zoneSpecs.zones) || [];
    const spec = specZones.find((z) => z.zoneId === props.zoneId);
    const specRing = spec && spec.rings ? spec.rings[0] : null;

    if (spec && (spec.rulings || []).length > 0) {
      html += `<div class="result-section-title">边界裁定说明</div>`;
      html += `<ul class="small mb-1 ps-3">`;
      spec.rulings.forEach((ruling) => {
        html += `<li>${safeText(ruling.edge)}界原文“${safeText(ruling.original)}”，当前按“${safeText(ruling.adopted)}”绘制`;
        if (ruling.decidedAt) {
          html += `（${safeText(ruling.decidedAt)} 裁定）`;
        }
        if (ruling.reason) {
          html += `<div class="text-muted">依据：${safeText(ruling.reason)}</div>`;
        }
        html += `</li>`;
      });
      html += `</ul>`;
    }

    if (specRing) {
      html += `<div class="result-section-title">边界逐段来源</div>`;
      html += `<div class="small text-muted mb-1">逐段反查最贴近的道路/河流,从某个路口出发沿该要素走到下一个路口。</div>`;
      html += `<ol class="small mb-1 ps-3">`;
      specRing.steps.forEach((step) => {
        const badge = SOURCE_BADGES[step.source] || SOURCE_BADGES.legacy;
        const along = step.along
          ? safeText(step.along.name || step.along.roadId)
          : "无具名要素";
        html += `<li>${safeText(step.side)} 沿 ${along} ${Math.round(step.lengthM)} 米`;
        html += ` <span class="badge ${badge.cls}">${badge.label}</span>`;
        if (step.needsRuling) {
          html += ` <span class="badge text-bg-warning">待裁定</span>`;
        }
        html += `</li>`;
      });
      html += `</ol>`;
      const pending = (specRing.needsRulingSteps || []).length;
      const passed = specRing.verification && specRing.verification.ok;
      html += `<div class="small text-muted">契约自检:${passed ? "通过" : "未通过"};待裁定 ${pending} 段</div>`;
    }

    html += `<div class="result-section-title">对应学校</div>`;
    if (!school) {
      html += `<div class="text-muted small">暂未关联学校信息</div>`;
    } else {
      html += `<div class="zone-school-card">`;
      html += `<div class="zone-school-name">${safeText(school.name)}${dataStatusBadge(school.dataStatus)}</div>`;
      html += `<div class="zone-meta-grid">`;
      html += `<div><span>学校地址：</span><strong>${safeText(school.address)}</strong></div>`;
      html += `<div><span>联系电话：</span><strong>${safeText(school.phone)}</strong></div>`;
      html += `<div><span>所属区县：</span><strong>${safeText(school.district)}</strong></div>`;
      html += `<div><span>学校类型：</span><strong>${safeText(school.type)}</strong></div>`;
      html += `</div>`;
      if (school.sourceName) {
        html += `<div class="zone-school-source small text-muted"><i class="bi bi-journal-text"></i> 资料来源：${safeText(school.sourceName)}</div>`;
      }
      if (school.website) {
        html += `<div class="zone-school-website"><i class="bi bi-globe"></i><a href="${safeUrl(school.website)}" target="_blank" rel="noopener noreferrer">学校官网</a></div>`;
      }
      html += `</div>`;
    }

    html += `<div class="result-section-title">关联政策</div>`;
    if (relatedPolicies.length === 0) {
      html += `<div class="text-muted small">暂无关联政策</div>`;
    } else {
      html += `<ul class="small mb-0">`;
      relatedPolicies.forEach((p) => {
        const hasValidUrl = p.url && p.url !== "#";
        if (hasValidUrl) {
          html += `<li><a href="${safeUrl(p.url)}" target="_blank" rel="noopener noreferrer" class="policy-link-text">${safeText(p.title)}</a></li>`;
        } else {
          html += `<li>${safeText(p.title)}</li>`;
        }
      });
      html += `</ul>`;
    }

    html += `<div class="result-section-title">历年调整记录</div>`;
    if (history.length === 0) {
      html += `<div class="text-muted small">暂无调整记录</div>`;
    } else {
      html += `<div class="zone-history-timeline">`;
      history.forEach((h) => {
        html += `<div class="zone-history-item">`;
        html += `<div class="zone-history-year">${safeText(h.year)}</div>`;
        html += `<span class="zone-history-change">${safeText(h.changeType || h.change)}</span>`;
        html += `<div class="zone-history-title">${safeText(h.title)}</div>`;
        if (h.description) {
          html += `<div class="zone-history-desc">${safeText(h.description)}</div>`;
        }
        if (h.reason) {
          html += `<div class="zone-history-reason">原因: ${safeText(h.reason)}</div>`;
        }
        html += `</div>`;
      });
      html += `</div>`;
    }

    return html;
  };

  /** 渲染学区查询结果面板:按学段分组展示小学/初中学区详情 */
  const renderResult = (ctx) => {
    const panel = document.getElementById("resultPanel");
    if (!panel) return;

    const zonesByStage = ctx && ctx.zonesByStage;
    const hasZone =
      zonesByStage &&
      ((zonesByStage.primary && zonesByStage.primary.length > 0) ||
        (zonesByStage.middle && zonesByStage.middle.length > 0));

    if (!hasZone) {
      panel.innerHTML = `<div class="result-tip"><div>暂无学区数据</div></div>`;
      return;
    }

    let html = "";
    ["primary", "middle"].forEach((stageKey) => {
      const features = zonesByStage[stageKey] || [];
      if (features.length === 0) return;
      html += `<div class="result-stage-title">${STAGE_LABELS[stageKey]}</div>`;
      features.forEach((feature) => {
        if (feature && feature.properties) {
          html += renderZoneBlock(feature, ctx);
        }
      });
    });

    panel.innerHTML = html;
  };

  /** 渲染数据加载失败错误状态,隐藏主内容并显示错误提示 */
  const renderError = (message) => {
    const errEl = document.getElementById("errorState");
    const mainEl = document.getElementById("mainContent");
    const loadEl = document.getElementById("loadingState");
    if (loadEl) loadEl.style.display = "none";
    if (mainEl) mainEl.style.display = "none";
    if (errEl) {
      errEl.style.display = "block";
      errEl.innerHTML =
        `<strong><i class="bi bi-exclamation-octagon-fill"></i> 加载失败:</strong> ${message || "未知错误"}` +
        `<hr><div class="small">${AppConfig.texts.loadErrorTip}</div>`;
    }
  };

  /** 渲染网站说明:项目身份、资料来源与状态标签含义 */
  const setBoundaryNotice = () => {
    const container = document.getElementById("boundaryNotice");
    if (!container) return;
    container.innerHTML =
      `<div class="boundary-notice">` +
      `<ul>` +
      `<li>本站由智慧入学·学区治理课题组维护，汇总泰山区义务教育入学相关的公开政策、学校信息和学区资料。</li>` +
      `<li>政策卡片标注发布机构、发布日期与原文链接；学区与学校结果标注资料来源、适用年份和核验状态。</li>` +
      `<li><span class="badge text-bg-success">官方来源</span> / <span class="badge text-bg-success">已核验</span> 表示资料有公开文件或政策依据；<span class="badge text-bg-warning">待核验</span> 表示仍为人工整理或近似内容。</li>` +
      `<li>“边界裁定说明”列出官方原文与当前绘制不一致的边界、采信结果和裁定日期。</li>` +
      `<li>入学条件自查依据当年招生工作方案提示需核验的条件和建议材料，不预测录取结果。</li>` +
      `<li>联系方式来自公开资料；本机记录只保存在当前浏览器，不会发送到任何单位。</li>` +
      `<li>地址或情形无法判定时，请通过下方联系方式或教育主管部门确认。</li>` +
      `</ul>` +
      `</div>`;
  };

  /** 公共接口 */
  return {
    renderStats,
    renderResult,
    renderNoMatch,
    renderDefaultResultTip,
    renderError,
    setBoundaryNotice,
    dataStatusBadge,
    accuracyBadge,
    safeText,
    safeUrl,
  };
})();

export default RenderService;
