# 智慧入学 · 学区治理

> 泰山区义务教育入学信息辅助查询 · 阶段性原型

面向泰山区义务教育入学家庭的信息辅助查询工具，把**学区划分、招生政策、入学条件自查与常见问题**整合进一个页面。项目同时包含面向维护人员的学区边界数据治理工具。
前端是 Vanilla JS + Leaflet 的纯静态站点，另有一个只做搜索代理的 Backend Lite；无数据库、无登录注册。

---

## 一、文档导航

本 README 只做**项目门面**（是什么、有什么、怎么跑）。细则按职责拆分：

| 文档                                                                                   | 内容                                                          |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [CONTRIBUTING.md](CONTRIBUTING.md)                                                     | **改任何源文件前必读**：模块/数据/样式/Git 规范、密钥边界     |
| [docs/architecture.md](docs/architecture.md)                                           | 模块架构、初始化顺序、数据文件与数据流、坐标约定              |
| [docs/development.md](docs/development.md)                                             | 本地运行、生产部署与更新、命令速查、排错 FAQ                  |
| [docs/reference/使用说明-路网交点脚本.md](docs/reference/使用说明-路网交点脚本.md)     | 一条命令导入路网 → 交点构建 → B/C 缺陷诊断与修复 → 发布全流程 |
| [docs/roadmap.md](docs/roadmap.md)                                                     | 后续扩展方向                                                  |
| [docs/reference/zone-school-list.md](docs/reference/zone-school-list.md)               | 学区-学校清单（v1.0 草案，映射以 `data/zones.geojson` 为准）  |
| [docs/planning/完善规划.md](docs/planning/完善规划.md)                                 | 项目完善规划（Public Beta 阶段目标与 P0-P2 任务）             |
| [docs/archive/planning/项目情况总结.md](docs/archive/planning/项目情况总结.md)         | 项目交接文档（背景、技术决策与历史状态）                      |
| [docs/archive/planning/学区边界临时规划.md](docs/archive/planning/学区边界临时规划.md) | 学区边界修复的阶段性方案（已替代）                            |
| [docs/archive/planning/学区边界修复脚本规划.md](docs/archive/planning/学区边界修复脚本规划.md) | 学区边界修复脚本的详细设计与实施记录（已替代）        |
| [docs/archive/planning/111.md](docs/archive/planning/111.md)                           | 部署前置改造规划（Backend Lite / 数据版本 / 发布门禁）        |
| [docs/archive/planning/学区新增范围重叠处理规划.md](docs/archive/planning/学区新增范围重叠处理规划.md) | 新增学区与既有学区重叠的处理方案（已完成）          |
| [docs/audits/项目定位审核-2026-12-05.md](docs/audits/项目定位审核-2026-12-05.md)       | 项目定位审核与后续审核基线                                    |
| [docs/audits/死代码清理证据清单-2026-12-05.md](docs/audits/死代码清理证据清单-2026-12-05.md) | `scripts/`、`tools/` 入口、依赖、保留与退役证据清单 |

> 规范类内容只在 CONTRIBUTING.md 维护一份，其余文档一律链接引用，不复制。

---

## 二、核心功能

- **数据概览** — 学区 / 学校 / 政策 / FAQ 统计卡片
- **搜索查询** — 学校、小区、道路或地址关键词；本地索引优先，无命中时经后端 `/api/search` 代理联网查询
- **学区地图与查询** — Leaflet + 天地图，初中蓝 / 小学绿；点击地图或搜索地址，用 Turf 做点面判断，同一坐标可同时返回小学 + 初中归属
- **查询结果面板** — 按学段分组展示学区名 / 招生范围 / 学校信息（地址、电话、官网）/ 关联政策 / 历年调整时间线；学校信息标注资料来源
- **招生政策与年度对比** — 分类 + 年份双向筛选；相邻年份差异对比
- **入学条件自查** — 按学段 / 户籍 / 住房情形匹配规则，输出情形分类、需核验条件、建议材料与政策依据（**不做录取概率预测**）
- **常见问题** — 关键词搜索 + 分类筛选 + 展开收起 + 关联跳转，并标注资料来源与核验状态
- **本机记录** — 查询备注保存到当前浏览器 localStorage，不发送到任何单位
- **学段筛选** — 只控制地图上学区的显隐，不影响查询结果

### 产品结构

- **公众查询面**：面向家长，只读消费已发布数据，提供地图查询、政策浏览、条件自查与常见问题。
- **内部治理面**：面向维护与审核人员，提供边界点选编辑器、路网与区界比对、草稿校验和受控写入。
- **共享发布层**：以 `data/releases/<版本>/` 的不可变快照连接两者，未经审核的数据不进入公众查询面。

---

## 三、技术栈

| 类别     | 技术                                           | 版本                         |
| -------- | ---------------------------------------------- | ---------------------------- |
| 基础     | HTML5 / CSS3 / Vanilla JavaScript (ES Modules) | —                            |
| 构建工具 | Vite (dev / build / preview)                   | 8.x                          |
| UI 框架  | Bootstrap 5 + Bootstrap Icons                  | 5.3.2 / 1.11.3               |
| 地图     | Leaflet + 天地图在线瓦片 (WMTS)                | 1.9.4                        |
| 空间计算 | Turf.js (`booleanPointInPolygon`)              | 6.5.0                        |
| 数据     | 本地 JSON / GeoJSON（按版本目录组织）          | —                            |
| 后端     | FastAPI + uvicorn + httpx                      | 见 `server/requirements.txt` |
| 代码规范 | ESLint 扁平配置                                | 9.x                          |

**不使用** Vue / React / Angular / TypeScript / 商业地图 API / Node 后端（后端为 Python，只做代理）。

---

## 四、快速开始

前置要求：Node.js 20.19+ 或 22.12+（Vite 8 要求）；Python 3.10+（仅联网搜索需要）。

```bash
npm install
npm run dev:all   # 后端 + 前端一键启动（Windows）
npm run dev       # 只跑前端，/api 自动代理到 8010
```

未启动后端时，地图、学区查询、政策、自查等本地功能不受影响，仅"本地无匹配时的联网搜索"不可用。

> ⚠️ 不要直接双击 `index.html`：`file://` 协议下 ES Module 与 `fetch()` 会被浏览器拦截。

环境变量配置、后端单独启动、生产构建与完整命令表见 [docs/development.md](docs/development.md)。

---

## 五、目录结构

```
smart-admission/
├── index.html / vite.config.js / eslint.config.js / package.json
├── js/            # ES Modules 前端源码（config / dataService / render / mapService /
│                  #   searchService / policyService / simulatorService / faqService /
│                  #   interactionService），入口为 main.js
├── css/style.css  # 全局样式（含所有模块）
├── public/        # 随构建原样复制的静态资源：vendor/ 本地化第三方库、images/ 头图
├── data/          # current.json 版本指针 + releases/<版本>/ 不可变快照 + 工作副本
├── server/        # Backend Lite（FastAPI：health / version / search 三组路由）
├── deploy/        # 生产部署样例：nginx/ 站点配置、systemd/ 服务单元
├── tools/         # 内部数据治理工具台（边界编辑器、路网与区界报告查看器）
├── scripts/       # cli/ 正式入口、migrations/ 迁移、legacy/ 历史流程、lib/ 共享核心与 dev.ps1
└── docs/          # architecture / development / roadmap 等现行文档
                   #   reference/ 官方来源与操作手册，planning/ 有效规划，
                   #   audits/ 审核记录，archive/ 已完成或已替代的历史文档
```

各模块职责见 [docs/architecture.md](docs/architecture.md)，文件级说明见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 六、项目边界

> 当前项目为阶段性原型，不是教育主管部门官方招生、录取或业务受理系统。

- 后端只提供 health / version / 搜索代理三个接口，**不含**数据库、登录注册、真实在线咨询。
- 业务逻辑全在前端：学区点面判断、数据加载、政策匹配均在浏览器内完成。
- 地图底图使用天地图在线瓦片服务；学区边界依据公开四至资料整理绘制。
- 数据按来源分层：政策与自查规则来自公开招生文件；学区边界、学校、地址点和 FAQ 包含人工整理或待核验内容。发布包按项保留 `dataStatus`、来源和边界精度字段，FAQ 页面展示核验状态。
- 本机记录只保存在浏览器，不会送达任何单位；当前不包含报名、材料审核、办理进度或账号能力。

---

**项目维护者**：智慧入学·学区治理课题组 · **版本**：阶段性原型 v1.0
