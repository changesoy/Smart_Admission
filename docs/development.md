# 开发与运行

> 本文覆盖**本地运行、构建部署、命令速查与排错**。
> 模块/数据/样式/密钥等规范以 [CONTRIBUTING.md](../CONTRIBUTING.md) 为准；系统结构见 [architecture.md](architecture.md)。

---

## 一、前置要求

- Node.js 20.19+ 或 22.12+（含 npm，Vite 8 要求）—— 开发、构建、数据校验均依赖
- Python 3.10+ —— **仅联网搜索需要**，不涉及后端时可不装
- 现代浏览器（Chrome / Edge / Firefox 最新版）

> ⚠️ 不要直接双击 `index.html` 运行。浏览器对 `file://` 协议下的 ES Module 与 `fetch()` 有跨域限制，会导致页面无法加载。

---

## 二、首次准备

```bash
# 1. 前端依赖（Vite + ESLint + Playwright）
npm install

# 2. 浏览器集成测试依赖（可选，仅运行 test:e2e 需要）
npx playwright install chromium

# 3. 后端虚拟环境与依赖（仅联网搜索需要）
python -m venv .venv
.venv\Scripts\pip.exe install -r server/requirements.txt

# 4. 环境变量：复制模板后填入服务端 Key
copy .env.example .env
```

`.env` 关键项（模板见 [.env.example](../.env.example)）：

| 变量                         | 说明                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `TIANDITU_SEARCH_TK`         | 天地图**服务端**搜索 Key，与前端瓦片 Key 不同，留空则联网搜索返回 `TOKEN_MISSING` |
| `DATA_DIR`                   | 数据目录，开发为 `./data`，生产为 `/workspace/data`                               |
| `APP_VERSION` / `BUILD_TIME` | 留空时分别回退到 `package.json` 版本 / 上报 `null`                                |
| `SEARCH_TIMEOUT_SECONDS` 等  | 搜索代理超时、缓存 TTL、限流阈值                                                  |

`.env` 已加入 `.gitignore`，**不要提交**。生产环境建议直接注入环境变量而非落地文件。

---

## 三、启动方式

### 方式 A：一键启动（Windows）

```bash
npm run dev:all
```

等价于执行 `scripts/dev.ps1`：

1. 检查 `.venv` / `.env` / 天地图服务端 Key，缺失时给出明确提示（不静默跳过）；
2. 在**独立窗口**启动后端 uvicorn（`--reload`，端口 8010）；
3. 在**当前窗口**启动 Vite（端口 5173）。

> Ctrl+C 只结束前端，独立窗口中的后端仍会继续运行，需手动关闭。

### 方式 B：只跑前端

```bash
npm run dev     # http://localhost:5173，/api 自动代理到 8010
```

未启动后端时，地图、学区查询、政策、自查等本地功能不受影响；只有"本地无匹配时的联网搜索"会提示查询失败，属预期行为。

### 方式 C：分别手动启动

```bash
# 终端 1：后端（端口需与 vite.config.js 的 API_TARGET 一致）
.venv\Scripts\python.exe -m uvicorn server.app:app --port 8010 --reload

# 终端 2：前端
npm run dev
```

页面打开后会自动读取 `data/current.json` 指针，并行加载该版本下的全部数据文件，完成后初始化地图。

---

## 四、生产构建与部署

### 4.1 部署形态

生产环境采用「Nginx（HTTPS + 静态文件 + 反向代理）+ FastAPI 单进程」同域部署：

```text
浏览器 ──HTTPS──► Nginx :443
                   ├── /、/assets/、/vendor/、/images/、/data/  ──► /opt/smart-admission/dist
                   └── /api/*                                   ──► 127.0.0.1:8000 (uvicorn, systemd)
```

- Web Root 只放构建产物 `dist/`，**不要**把仓库根目录（含 `.env`、`scripts/`、`tools/`、`data/` 工作副本）暴露给外网。
- 第三方库（Leaflet / Turf / Bootstrap / Bootstrap Icons）与首页头图已本地化到 `public/vendor/`、`public/images/`，构建时复制到 `dist/`，页面不再依赖外部 CDN。
- 后端只监听 `127.0.0.1:8000`，由 Nginx 终止 HTTPS 并转发 `/api/*`；前端不打包后端地址。
- 限流与搜索缓存是进程内实现，**保持单 worker**（不要加 `--workers`）。
- 站点按域名根路径部署（静态资源使用 `/assets`、`/vendor` 等绝对路径）；如需子路径部署，需另行调整 Vite `base` 与 Nginx 配置。
- 本地可用 `npm run build && npm run preview` 预览构建产物（同样把 `/api` 代理到 8010）。

生产样例配置：

| 文件                                | 用途                                                         |
| ----------------------------------- | ------------------------------------------------------------ |
| `deploy/nginx/smart-admission.conf` | Nginx 站点配置：HTTPS 跳转、反代 `/api`、缓存头、压缩、屏蔽 `/docs` |
| `deploy/systemd/smart-admission.service` | systemd 服务：uvicorn 单进程、自动重启、`DATA_DIR` 指向 `dist/data` |

服务器示例布局：

```text
/opt/smart-admission/          # 仓库目录（Web Root 为其下的 dist/）
├── dist/                      # npm run build 产物，Nginx root 指向这里
├── server/                    # FastAPI 后端
├── data/                      # 工作副本与 releases/（构建只复制当前版本到 dist/data）
├── public/                    # 本地化静态资源（vendor/、images/）
├── deploy/                    # Nginx / systemd 样例配置
└── .venv/                     # Python 虚拟环境
/etc/smart-admission.env       # 生产环境变量（权限 600，不放入仓库）
```

### 4.2 上线前检查清单

```bash
# 前端与数据门禁（与 CI 一致）
npm ci
npm run check                # ESLint + validate:data
npm run test:zones
npm run validate:network
npm run validate:roads
npm run check:release        # 发布门禁（严格模式）
npm run build                # 构建 dist/
npm run test:e2e             # 本地浏览器验证（可选，需要 Chromium）

# 后端
python3 -m venv .venv
.venv/bin/pip install -r server/requirements.txt
.venv/bin/python -m server.tests.test_app
```

上线前人工确认：

- [ ] 部署分支 / 提交包含 `data/current.json` 指向的数据发布包（`data/releases/<版本>/` 存在）；
- [ ] 生产环境变量通过 systemd `EnvironmentFile` 或容器注入，**不要**把 `.env` 放进 Web Root；
- [ ] `TIANDITU_SEARCH_TK` 使用**服务端**天地图 Key，与 `js/config.js` 的前端瓦片 Key 分开；两枚 Key 均已按生产域名配置白名单/绑定，并确认配额；
- [ ] 服务器可出网访问 `https://api.tianditu.gov.cn`（`/api/search` 依赖）；浏览器可访问天地图瓦片服务；
- [ ] HTTPS 证书就绪，Nginx 已配置 80 → 443 跳转；
- [ ] 仅 `dist/` 作为 Web Root，确认 `/` 不暴露 `tools/`、`scripts/`、`data/` 工作副本与 `.env`；
- [ ] `/docs`、`/redoc`、`/openapi.json` 不对外暴露；
- [ ] 页面 Network 中静态资源均来自本站，无外部 CDN / 临时图床请求；
- [ ] 数据版本前后端一致：页面展示与 `/api/version` 的 `dataVersion` 均为 `data/current.json` 的版本。

### 4.3 首次部署

以下命令以服务器目录 `/opt/smart-admission` 为例，按实际路径与运行用户调整：

```bash
# 1. 获取代码并安装依赖
sudo git clone <仓库地址> /opt/smart-admission
cd /opt/smart-admission
git checkout <部署分支>
npm ci

# 2. 跑门禁并构建前端
npm run check && npm run test:zones && npm run check:release
npm run build

# 3. 安装后端依赖
python3 -m venv .venv
.venv/bin/pip install -r server/requirements.txt

# 4. 准备环境变量文件（不要提交到仓库）
sudo tee /etc/smart-admission.env >/dev/null <<'EOF'
TIANDITU_SEARCH_TK=<服务端天地图搜索 Key>
DATA_DIR=/opt/smart-admission/dist/data
APP_VERSION=1.0.0
BUILD_TIME=<本次构建时间>
SEARCH_TIMEOUT_SECONDS=5
SEARCH_CACHE_TTL_SECONDS=60
SEARCH_RATE_LIMIT_PER_MINUTE=30
EOF
sudo chown root:root /etc/smart-admission.env
sudo chmod 600 /etc/smart-admission.env

# 5. 安装并启动 systemd 服务（先按实际路径/用户修改文件内容）
sudo cp deploy/systemd/smart-admission.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now smart-admission
sudo systemctl status smart-admission

# 6. 安装 Nginx 站点配置（替换 server_name、证书路径、root）
sudo cp deploy/nginx/smart-admission.conf /etc/nginx/conf.d/
sudo nginx -t
sudo systemctl reload nginx
```

部署后验证：

```bash
curl -s https://<你的域名>/api/health
curl -s https://<你的域名>/api/version
curl -sI https://<你的域名>/data/current.json | grep -i cache-control
curl -sI https://<你的域名>/ | grep -i cache-control
```

期望：`/api/health` 返回 `ok=true`；`/api/version` 的 `dataVersion` 与当前发布版本一致；`/data/current.json` 为 `no-store`，`/` 为 `no-cache`；`/assets/` 与 `/data/releases/` 为长期缓存。随后用手机网络访问站点，实测地图瓦片、地址搜索、学区查询。

> 若不用 Nginx（不推荐用于生产），可把 systemd 启动参数中的 `--host` 改为 `0.0.0.0` 直接暴露 8000；这样会失去 HTTPS 与静态资源缓存策略，且 `/docs` 需要另行关闭。

### 4.4 应用（代码 / 前端）更新

```bash
cd /opt/smart-admission
git fetch origin
git checkout <部署分支>
git pull --ff-only

npm ci
npm run check && npm run test:zones && npm run check:release

# 建议保留上一份 dist 作为回滚备份
cp -a dist "dist.bak-$(date +%Y%m%d-%H%M%S)"
npm run build
```

- 仅前端静态资源变化：无需重启 Nginx 与后端进程，下一次请求即可拿到新文件。
- `server/` 或 Python 依赖有变化：先 `.venv/bin/pip install -r server/requirements.txt`，再 `sudo systemctl restart smart-admission`。
- `npm run build` 会清空 `dist/` 并**只复制当前数据版本**到 `dist/data/`，因此每次应用更新前应保留 `dist` 备份；需要回滚代码时用备份目录恢复。
- 更新完成后核对 `/api/version` 的 `appVersion` / `buildTime` 与页面是否加载正常。

### 4.5 仅数据更新（不重新构建前端）

数据版本与应用版本相互独立；数据更新只需发布新的不可变快照并切换指针，**不需要重新构建前端或重启后端**。

```bash
# 1. 本地：改工作副本数据 → 生成不可变快照 → 切换指针
node scripts/cli/data/new-data-release.mjs <新版本号>
# 编辑 data/current.json，把 version 改为 <新版本号>
npm run check
npm run check:release

# 2. 上线：先传新版本目录，再原子替换版本指针
rsync -av data/releases/<新版本号>/ \
  <部署用户>@<服务器>:/opt/smart-admission/dist/data/releases/<新版本号>/
scp data/current.json <部署用户>@<服务器>:/opt/smart-admission/dist/data/current.json.new
ssh <部署用户>@<服务器> \
  "mv /opt/smart-admission/dist/data/current.json.new /opt/smart-admission/dist/data/current.json"

# 3. 验证
curl -s https://<你的域名>/api/version
```

- 先传目录、再替换 `current.json`，避免指针短暂指向不存在的版本。
- `DATA_DIR` 按样例指向 `dist/data`，因此 `/api/version` 上报的就是线上实际提供的数据版本；若改为指向仓库 `data/`，需要同时同步两处数据。
- 指针与发布包规则见 [CONTRIBUTING.md 4.5 / 4.6 节](../CONTRIBUTING.md)（版本号格式 `YYYY.MM.N`，已发布快照不可修改）。
- **不要**为了数据更新再跑一次 `npm run build`，否则 `dist/data/releases/` 中的历史版本会被清空，无法快速回滚。
- 自 `2026.12.22` 起发布快照统一按 LF 写盘与计算清单（`.gitattributes` 同步为 `eol=lf`），Windows / Linux 全新 clone 的校验结果一致；更早版本保留原样，回滚到旧版本请使用部署目录中保留的原文件，不要依赖全新 clone 中的旧版本目录。

**回滚**：把 `/opt/smart-admission/dist/data/current.json` 的 `version` 改回上一版本即可（该版本目录需仍存在于 `dist/data/releases/`），无需重启；若指针指向不存在的版本，页面会显示带失败文件路径的错误提示而不会白屏。

### 4.6 常用排错

```bash
sudo systemctl status smart-admission
sudo journalctl -u smart-admission -f     # 后端日志（含未处理异常）
sudo tail -f /var/log/nginx/error.log     # Nginx 日志
sudo systemctl restart smart-admission
```

- `/api/search` 返回 `TOKEN_MISSING`：环境变量文件缺少 `TIANDITU_SEARCH_TK` 或服务未加载该文件。
- `/api/search` 返回上游错误：确认服务器能访问 `api.tianditu.gov.cn`，且 Key 为服务端 Key。
- 所有用户很快触发限流：检查 Nginx 是否传了 `X-Forwarded-For`，以及 uvicorn 是否带 `--proxy-headers --forwarded-allow-ips=127.0.0.1`。
- 更新数据后页面仍是旧内容：确认 `/data/current.json` 响应头为 `no-store` 且指针已替换为新版本。

---

## 五、命令速查

| 命令                                                                 | 作用                                                        |
| -------------------------------------------------------------------- | ----------------------------------------------------------- |
| `npm run dev`                                                        | 启动 Vite 开发服务器（热更新）                              |
| `npm run editor`                                                     | 打开学区边界点选编辑器                                      |
| `npm run dev:all`                                                    | 一键启动后端 + 前端（Windows）                              |
| `npm run build`                                                      | 构建到 `dist/`（含 `data/` 复制）                           |
| `npm run preview`                                                    | 本地预览 `dist/` 构建产物                                   |
| `npm run lint` / `npm run lint:fix`                                  | ESLint 检查 / 自动修复                                      |
| `npm run validate:data`                                              | 开发期数据校验（`data/` 工作副本，允许占位数据）            |
| `npm run check`                                                      | `lint` + `validate:data`，**提交前必跑**                    |
| `npm run check:release`                                              | 发布门禁（严格模式：清单/字节/哈希/占位/结构）              |
| `npm run audit:roads`                                                | 路网体检报告（断口、双线、示意线、悬空端点）                |
| `npm run data:district -- [--input <datav.json>] [--out <file>] [--write]` | 从 DataV 刷新泰山区行政区界（默认 dry-run）                 |
| `npm run build:intersections`                                        | 重算交点图（默认 dry-run，加 `--write` 才落盘）             |
| `npm run diagnose:junctions`                                         | 诊断 A 接近交点 / B 欠伸 / C 过冲（`--fix --write` 可修复） |
| `npm run validate:network`                                           | 校验网络节点、边与 zone 绑定                                |
| `npm run test:zones`                                                 | 学区拆分、新建、草稿与生成器 Node 测试                      |
| `npm run test:e2e`                                                   | Playwright 浏览器集成测试（覆盖首页、查询、政策、FAQ）      |
| `npm run create:zone -- <payload.json>`                              | 新建学区骨架（默认 dry-run，`--write` 落盘）                |
| `npm run test:server`                                                | 运行后端测试                                                |
| `node scripts/cli/data/new-data-release.mjs <版本号> [--effective-year <年>]` | 生成不可变数据发布包（不自动改指针）                        |

### 数据版本与发布门禁

数据版本流程（工作副本 → 生成快照 → 切换指针 → 回滚）与 `check:release` 的完整拒发项清单见
[CONTRIBUTING.md 第 4.5 / 4.6 节](../CONTRIBUTING.md)，此处不重复。

> 门禁当前状态：**通过**（`2026.12.22`，0 拒发、15 项提示）。提示项主要是占位数据与未被引用的
> 学校/政策，不阻断发布；新增拒发问题时应先修数据，不要放宽门禁规则。

### 持续集成（CI）

[.github/workflows/ci.yml](../.github/workflows/ci.yml) 在推送 `main` 和每个 PR 上运行两组任务：

- **前端校验与构建**：`npm ci` → `npm run check` → `npm run test:zones` → `npm run validate:network` → `npx playwright install --with-deps chromium` → `npm run test:e2e` → `npm run build` → `npm run check:release`
- **后端测试**：安装 `server/requirements.txt` 后执行 `npm run test:server`

ESLint 以 0 error 为门禁，既有 warning 不阻断；`check:release` 的拒发问题会阻断合并，提示项不阻断。
`validate:network` 在 CI 中用默认模式（未绑定 `edgeRefs` 为警告）；v2 整批切换前必须单独跑通
`npm run validate:network -- --strict`，该模式下未绑定步骤会作为错误阻断。
本地提交前至少跑通 `npm run check` 与 `npm run test:zones`；改动前端页面或交互时再跑 `npm run test:e2e`，改动发布数据时再跑 `npm run check:release`。

---

## 六、排错 FAQ

### Q1: 页面提示"加载失败"？

确认是通过 `npm run dev`（开发）或 `npm run preview`（生产预览）访问，而不是直接双击 `index.html`。
若数据文件缺失或路径变更也会导致加载失败，可查看 Network 面板确认，并核对 `data/current.json`
指向的版本目录是否存在。

### Q2: 地图区域空白、不显示？

打开浏览器控制台检查报错，常见原因：

1. 网络无法访问天地图瓦片服务 → 检查瓦片 Key 是否有效，或换用其他可访问的瓦片源；
2. 第三方库加载失败 → 见 Q3；
3. `mapContainer` 高度为 0 → 检查 CSS 是否被覆盖。

### Q3: 第三方库或头图加载失败？

主站第三方库（Leaflet / Turf / Bootstrap / Bootstrap Icons）已本地化在 `public/vendor/`，头图在 `public/images/`，由 Vite 原样复制到 `dist/`，不再依赖外部 CDN。
若出现样式或地图异常，先确认这些文件存在且服务器返回 200；需要升级库版本时替换 `public/vendor/` 下对应文件，并同步更新 `index.html` 中的引用路径（如有变化）。

### Q4: 点击地图后没反应？

1. 打开控制台，确认各模块初始化成功（`main.js` 中 `safeInit` 会隔离并打印失败模块）；
2. 检查 `data/current.json` 指向的版本目录下是否存在 `zones.geojson`（Network 面板），格式是否合法（可在 https://geojson.io 校验）；
3. 检查 Polygon 是否闭合（首尾点相同）。

### Q5: 搜索无结果？

搜索优先使用本地地址点和关键词索引匹配。需要联网的两种情形：本地完全无命中，或命中的地址点坐标缺失。

联网查询经后端 `/api/search` 代理天地图，**搜索范围（泰山区 / 岱岳区 / 泰山景区）在后端过滤**，
不在范围内的候选结果不会返回，因此不会出现"查询结果不在……范围内"这类提示。

> 提示"未找到匹配结果，请尝试更完整的地址"表示上游确实没有可用候选点，常见于学校 POI 未被天地图收录
> （例如部分新建学校）。可换用地标、道路名或完整门牌地址重试。

### Q5.1: 搜索提示"联网查询失败"？

几乎都是后端没起来。按第三章启动后端（默认 `127.0.0.1:8010`），并确认：

1. `.env` 中的 `TIANDITU_SEARCH_TK` 已填写**服务端** Key（浏览器端 Key 会被上游以 `301012` 拒绝）；
2. 后端端口与 `vite.config.js` 的 `API_TARGET` 一致；
3. 浏览器 Network 面板中 `/api/search` 的请求域名是前端同源域名，而非 `127.0.0.1:8010`（说明代理生效）。

地图、学区查询、政策与自查等功能不依赖后端，后端未启动时仍可正常使用。

### Q6: FAQ 搜索无结果？

搜索使用大小写不敏感 `includes` 匹配 question / answer / keywords。无交集时显示"暂无匹配的常见问题"，属正常行为。

### Q7: 政策筛选后无结果？

当前选中的"分类 + 年份"组合下确实没有匹配政策，会显示"暂无政策数据"，属正常行为。

### Q8: JSON 格式错误？

JSON 不能写注释、不能有尾随逗号、字符串必须用双引号。可用 https://jsonlint.com 校验。
