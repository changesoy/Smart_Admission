/**
 * config.js - 全局配置
 *
 * ⚠️ 修改前必读: CONTRIBUTING.md
 *
 * 功能: 为项目所有模块提供集中式配置,包括地图参数、天地图瓦片、数据路径、
 *       学区样式和提示文案。其他模块通过 `import AppConfig from "./config.js"` 读取配置。
 *
 * 关键结构:
 *   mapCenter    - [纬度, 经度], Leaflet setView 格式
 *   dataRelease  - 数据版本入口(指针文件 + 版本目录),决定本次会话使用哪一版数据
 *   dataPaths    - 数据文件名映射,实际路径由版本的版本目录前缀拼接得到
 *   zoneStyle    - 按 stage(初中middle/小学primary)和状态(default/hover/selected)分组的 Leaflet Path 选项
 *   tianditu     - 天地图 WMTS 瓦片模板 URL,需替换 {token} 占位符
 *   searchApi    - 联网地址搜索的服务端接口,由后端代理天地图并做范围过滤
 *
 * 注意: 本文件只保留瓦片 token。地址搜索的 token 存放于服务端环境变量
 *       (TIANDITU_SEARCH_TK),前端不再持有、也不再拼接搜索请求参数。
 */
const AppConfig = {
  /** 地图初始中心 [纬度, 经度] (Leaflet 格式) */
  mapCenter: [36.1947, 117.1297],
  /** 地图初始缩放级别 */
  mapZoom: 14,

  /**
   * 天地图瓦片服务配置,含 vec(矢量)/cva(标注)/img(影像)/cia(影像标注) 四层。
   * token 为浏览器端 Key,只能用于瓦片加载(必须在前端可见);地址搜索走服务端,
   * 使用另一枚服务端 Key,不得混用。
   */
  tianditu: {
    token: "913914b9096fb242c196babc64950515",
    vecUrl:
      "https://t{s}.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={token}",
    cvaUrl:
      "https://t{s}.tianditu.gov.cn/cva_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=cva&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={token}",
    imgUrl:
      "https://t{s}.tianditu.gov.cn/img_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=img&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={token}",
    ciaUrl:
      "https://t{s}.tianditu.gov.cn/cia_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=cia&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={token}",
    subdomains: ["0", "1", "2", "3", "4", "5", "6", "7"],
    attribution:
      '© <a href="https://www.tianditu.gov.cn/" target="_blank">天地图</a> · 国家地理信息公共服务平台',
  },

  /** 数据版本入口:先读指针拿到版本号,再按版本目录整包加载 */
  dataRelease: {
    currentPointer: "./data/current.json",
    releasesDir: "./data/releases",
  },

  /**
   * 数据文件名映射,键名与 DataService.loadAllData 解构顺序对应。
   * 实际请求路径由 DataService 拼成 `${releasesDir}/${version}/${文件名}`,
   * 因此这里只写文件名,不写目录。
   */
  dataPaths: {
    zones: "zones.geojson",
    district: "district.geojson",
    roads: "roads.geojson",
    intersections: "intersections.geojson",
    zoneSpecs: "zone_specs.json",
    schools: "schools.json",
    policies: "policies.json",
    faq: "faq.json",
    contacts: "contacts.json",
    policyDiff: "policy_diff.json",
    addressPoints: "address_points.json",
    keywordsIndex: "keywords_index.json",
    zonesHistory: "zones_history.json",
    rumors: "rumors.json",
    simulatorRules: "simulator_rules.json",
  },

  /** 学区图层样式,按学段(stage)和交互状态分组,值为 Leaflet Path 选项 */
  zoneStyle: {
    middle: {
      default: {
        color: "#0066CC",
        weight: 2,
        fillColor: "#0066CC",
        fillOpacity: 0.2,
      },
      hover: {
        color: "#0066CC",
        weight: 2,
        fillColor: "#0066CC",
        fillOpacity: 0.35,
      },
      selected: {
        color: "#F0A04B",
        weight: 3,
        fillColor: "#F0A04B",
        fillOpacity: 0.45,
      },
    },
    primary: {
      default: {
        color: "#1B7A43",
        weight: 2,
        fillColor: "#2ECC71",
        fillOpacity: 0.2,
      },
      hover: {
        color: "#1B7A43",
        weight: 2,
        fillColor: "#2ECC71",
        fillOpacity: 0.35,
      },
      selected: {
        color: "#F0A04B",
        weight: 3,
        fillColor: "#F0A04B",
        fillOpacity: 0.45,
      },
    },
  },

  /** 边界道路图层样式:主路(金) / 次干路 / 支路,同色不同粗细 */
  roadStyle: {
    road: {
      important: { color: "#c9a227", weight: 4 },
      normal: { color: "#c9a227", weight: 2.2 },
      /** 支路(住宅区/生活街区等):同主路颜色但更细,保证路网完整又不抢视觉 */
      minor: { color: "#c9a227", weight: 1.2 },
    },
    river: { color: "#0ea5e9", weight: 3 },
    rail: { color: "#57534e", weight: 2, dashArray: "8 5" },
  },

  /** 路-路交点图层样式:红色圆点,浮于路网之上,便于核对交点是否落在真实路口 */
  intersectionStyle: {
    radius: 4,
    color: "#7f1d1d",
    weight: 1,
    fillColor: "#dc2626",
    fillOpacity: 0.95,
  },

  /** 区界图层样式:泰山区行政边界,虚线常显、不填充、不拦截地图点击 */
  districtStyle: {
    color: "#b91c1c",
    weight: 3,
    dashArray: "10 6",
    fill: false,
    interactive: false,
  },

  /**
   * 联网地址搜索接口(同源相对路径,由 vite 代理或 Nginx 转发到后端)。
   * 服务端负责拼接 keyword、限定搜索范围(泰山区 + 岱岳区 + 泰山景区)与持有 token。
   */
  // BASE_URL 由 Vite 注入(默认 "/", 子路径部署时为 "/mounttai/"), 保证同源子路径下仍指向本站
  searchApi: `${(import.meta.env && import.meta.env.BASE_URL) || "/"}api/search`,

  /** 界面提示文案,供 RenderService 等模块引用 */
  texts: {
    defaultResultTip: "请点击地图上的学区或任意点位以查询学区信息。",
    noMatchTip:
      "未匹配到当前数据范围内学区。请尝试点击地图中彩色边界范围内的位置,或查询泰山区范围内的地址。",
    loadingTip: "数据加载中…",
    loadErrorTip:
      "数据加载失败。请确认通过 HTTP 服务运行(如 npm run dev),而不是直接双击 HTML。",
  },
};

export default AppConfig;
