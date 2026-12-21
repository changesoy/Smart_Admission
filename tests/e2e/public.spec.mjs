import { test, expect } from "@playwright/test";

/** 等待数据加载完成：loadingState 隐藏且统计卡片已渲染 */
const waitForApp = async (page) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.locator("#loadingState")).toBeHidden();
  await expect(page.locator(".stat-number").first()).toBeVisible();
};

test("首页加载且不显示边界道路与路-路交点控件", async ({ page }) => {
  await waitForApp(page);

  await expect(page.locator("h1")).toContainText("入学信息辅助查询");
  await expect(page.locator("#showRoads")).toHaveCount(0);
  await expect(page.locator("#showIntersections")).toHaveCount(0);
  await expect(page.getByText("边界道路", { exact: true })).toHaveCount(0);
  await expect(page.getByText("路-路交点", { exact: true })).toHaveCount(0);
  await expect(page.locator(".leaflet-roadPane-pane")).toHaveCount(0);
  await expect(page.locator(".leaflet-intersectionPane-pane")).toHaveCount(0);
});

test("地址搜索返回学区并展示学校信息", async ({ page }) => {
  await waitForApp(page);

  await page.locator("#searchInput").fill("山东省泰安第六中学新校区");
  const firstSuggestion = page.locator(".search-suggestion-item").first();
  await expect(firstSuggestion).toBeVisible();
  await firstSuggestion.click();

  await expect(page.locator("#resultPanel")).toContainText("学校信息");
  await expect(page.locator("#resultPanel")).toContainText("山东省泰安第六中学新校区");
  await expect(page.locator("#resultPanel")).not.toContainText("边界裁定说明");
  await expect(page.locator("#resultPanel")).not.toContainText("边界逐段来源");
});

test("政策搜索可过滤并显示空状态", async ({ page }) => {
  await waitForApp(page);

  await page.locator("#policySearchInput").fill("阳光招生");
  await expect(page.locator("#policyList .policy-card").first()).toBeVisible();

  await page.locator("#policySearchInput").fill("不存在的政策关键词");
  await expect(page.locator("#policyList")).toContainText("暂无匹配的政策数据");
});

test("常见问题搜索可过滤并显示空状态", async ({ page }) => {
  await waitForApp(page);

  await page.locator("#faq-search").fill("随迁子女");
  await expect(page.locator("#faq-list .faq-item").first()).toBeVisible();

  await page.locator("#faq-search").fill("不存在的常见问题关键词");
  await expect(page.locator("#faq-list")).toContainText("暂无匹配的常见问题");
});
