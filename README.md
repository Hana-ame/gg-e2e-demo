# 文本召回画布

一个**长期本地知识卡片管理系统**：本地 Node 服务 + SQLite 数据库保存轻量知识卡片指针（标题 + `path` + ≤120 字短说明 + 维度值），画布把它们投影到动态黎曼球 2D 地图上；完整长文本永远留在 `E:\knowledge-base` 的 Markdown 原文里，按卡片 `path` 访问。**不使用 localStorage，也不依赖 GitHub Pages 静态部署。**

## 本地运行

```bash
npm ci
npm run local      # http://127.0.0.1:8789：SQLite API + 前端（没有 dist 时自动挂 Vite 中间件）
```

其他方式：

```bash
npm run build      # 生成 dist（CI 负责）
npm run dev:api    # 仅启动 SQLite API（8789）
npm run dev        # 仅启动 Vite（5173，/api 代理到 8789）
```

环境变量：`PORT`（默认 `8789`）、`HOST`（默认 `127.0.0.1`）、`TEXT_RECALL_DB`（默认 `data/text-recall.db`）。

## 长期知识卡片生命周期

- **唯一事实源**：`data/text-recall.db`（Node 22 内置 `node:sqlite`，WAL 模式，无需额外数据库依赖）。
- **卡片字段**：`id`、`title`、`path`（相对知识库根的 POSIX 路径）、`summary`（≤120 字）、`source_hash`、`archived`、`created_at`、`updated_at` 与全部维度值。不存 Markdown 正文、历史版本或 embedding。
- **维度所有权**：`dimensions.owner` 区分 `auto`（脚本拥有）与 `manual`（人拥有）。同步只重算 `auto-*` 维度，绝不覆盖人工拖过的 `manual` 维度与访问锚点。
- **同步本地 KB**：

```bash
npm run sync:kb                                  # 默认扫描 notes/ 与 indexes/
npm run sync:kb -- --fresh                       # 先重建空库（保留备份后再用）
npm run sync:kb -- --dry-run                     # 只扫描不写库
npm run sync:kb -- --dirs indexes                # 只同步索引层
npm run sync:kb -- --kb-root /mnt/e/knowledge-base --db data/text-recall.db
```

同步规则：

1. 1 篇 Markdown = 1 张卡片（`path` 为相对路径）；标题取 frontmatter `title` → 第一个标题 → 文件名；短说明取 `summary/description` → 首个普通段落 → 标题，统一截断 120 字；`sourceHash` 为正文 SHA-1 前 10 位。
2. 自动维度（全部限制在 `[-2.5, 2.5]`，0 保留给 ∞/缺失）：`auto-time` 时间（按更新时间做百分位铺开，避免同日期堆叠）、`auto-link` 关联（出链数 log 归一 + 稳定抖动）、`auto-size` 篇幅（按字节 log 做百分位铺开）、`auto-kind` 类型（`indexes/` 2.5，`notes/` -2.5）。`--fresh` 重建后只保留 4 个自动维度，并补一个空的 `manual-focus`（关注）人工维度。
3. **重命名/移动追踪**：旧 `path` 消失但 `sourceHash` 命中已有卡片时，原地更新 `path`，保留 `id` 和人工维度值。
4. **缺失归档**：未匹配到的旧卡片标 `archived = 1`，画布默认隐藏；重新出现时自动恢复。`--no-archive` 可关闭归档。
5. **人工字段安全**：同步事务只写 `auto-*` 维度值；人工维度、锚点位置、当前视角保持不变（首次建库/新增自动维度时默认切到 `auto-time × auto-size`）。
6. **增量保存**：前端拖动/编辑只提交 diff（单卡 PATCH / 建卡 POST / 删卡 DELETE / 维度 PUT / 锚点 PUT / 视角 PUT），不会因为卡片库变大而每次上传整份状态。

## MCP（agent 读写同一 SQLite 库）

```bash
npm run mcp        # stdio MCP server；TEXT_RECALL_DB 可指定数据库路径
```

MCP 客户端配置命令示例（把绝对路径换成本机仓库路径）：

```json
{
  "mcpServers": {
    "text-recall-canvas": {
      "command": "npx",
      "args": ["tsx", "/home/lumin/text-recall-canvas/server/mcp.ts"],
      "env": { "TEXT_RECALL_DB": "/home/lumin/text-recall-canvas/data/text-recall.db" }
    }
  }
}
```

工具：

- `list_anchors`：列出全部维度、访问锚点与数据库统计；
- `recall_by_anchor`：按命名锚点召回；默认 `metric="value"`（atan 分位距离，正负大数分离），也可传 `metric="sphere"` 用球面大圆角距；返回 `metric/distance/value_distance/distance_rad`；
- `recall_at`：按任意两维与 `(a, b)` 坐标召回，同样支持 `metric="value" | "sphere"`（默认 `value`）；
- `search_cards`：SQLite FTS5（trigram）按标题 / path / 短说明 / tags 搜索，支持 `tag/path_prefix/kind/updated_after/sort` 过滤；
- `get_related_cards`：按 `id` 或 `path` 返回相关卡片（真实出链/反链、二跳、共引、共享稀有标签），含 `relatedScore` 与 `reasons`；
- `get_card`：按 `id` 或 `path` 读单卡完整元数据；
- `create_card`：新建知识卡片；
- `update_card`：修改标题、短说明、`path`、`archived` 或维度值；
- `set_card_position`：按 `dimX/dimY/a/b` 修改卡片坐标（等价于画布拖动）；
- `delete_card`：删除卡片；
- `upsert_anchor`：新建/修改命名访问锚点。

拿到 `path` 后由 agent 用文件工具读取知识库原文；MCP 不返回长正文。

## HTTP API

- `GET /api/health`：状态与统计（active/archived 卡片数、维度数、锚点数）
- `GET /api/state` / `PUT /api/state`：读取完整画布 / 整库导入快照（保留归档行）
- `GET /api/cards?q=&tag=&path_prefix=&kind=&updated_after=&sort=&limit=&offset=&archived=true`：SQLite FTS5 全局搜索与过滤
- `POST /api/cards`、`GET/PATCH/DELETE /api/cards/:id`：单卡读取/写入（`path` 也可作为 `:id`）
- `GET /api/cards/:id/related?limit=`：相关卡片排序与原因
- `GET /api/cards/:id/content`：按卡片 path 只读返回 Markdown 原文（2 MB 上限）
- `PUT /api/dimensions`、`PUT /api/view`、`PUT /api/anchors`：维度、视角、锚点
- 非 `/api/*` 请求：有 `dist/index.html` 时托管静态页，否则走 Vite 中间件

SQLite 表：`dimensions`、`cards`、`card_values`、`card_links`、`card_tags`、`card_fts`（FTS5）、`anchors`、`settings`。备份可直接复制 `data/text-recall.db*`（先停服务最稳），导出整库快照用 `curl http://127.0.0.1:8789/api/state`。

## 画布规则

- **只有知识卡片节点**：每张卡片是投影平面上的一个标记点，带标题、`path`、当前两维数值。
- **访问锚点**：agent 仅以约 `15px` 的小球锚点出现，坐标存在球面 `(a, b)` 空间，可拖动。
- **每次只映射两个坐标**：顶栏随时切换 X / Y；其余维度只在右侧面板与召回列表中显示数字。
- **重合点聚合**：同一屏幕点（尤其大量 `(0,0)` → 北极 ∞）聚合成带数量 badge 的圆点，点击可在右侧搜索、分页展开。
- **全局搜索**：右侧概览提供 SQLite 全局卡片搜索（标题/path/短说明），点击结果即选中并居中该卡片。
- **大量卡片**：视口裁剪 + 34px 起自适应聚簇（标记上限 120 个，超过上限时增大聚簇半径）+ 空间索引标签避让（标签避开其它标签和聚合圆点，最多 240 标签）；拖拽/旋转/滚轮期间聚簇成员冻结、只投影固定锚点随球移动，标签暂时隐藏，停下后再重新聚簇，避免移动时聚合点和标签乱跳。拖拽/旋转用扁平数组投影与聚簇，避免大库卡顿。默认初始缩放 `0.55`，可直接滚轮放大查看局部卡片。
- **动态黎曼球 + 球极投影**

  1. 数据球极化到单位球 $S^2$（$r^2 = a^2 + b^2$）：

     $$
     P = (X, Y, Z) = \left(\frac{2a}{1 + r^2},\; \frac{2b}{1 + r^2},\; \frac{1 - r^2}{1 + r^2}\right)
     $$

     - $(0, 0) \to$ 北极 $(0, 0, +1)$（∞）；$\pm$大数 $\to$ 南极 $(0, 0, -1)$，方向 $\operatorname{atan2}(b, a)$ 保留。

  2. 随拖动旋转球面并实时球极投影到 2D 屏幕：

     $$
     P' = (X', Y', Z') = R(q)\cdot P,\qquad
     x = c_x + k\frac{X'}{1 - Z'},\qquad
     y = c_y - k\frac{Y'}{1 - Z'}
     $$

     - 拖空白 = 单位四元数旋转；滚轮 = 改焦距 $k$（不缩放文字）；拖卡片/锚点 = 逆球极投影反算 `(a, b)`；
     - 锚点召回 = 按黎曼球面大圆角距排序，不随视角旋转漂移。

## 检查与构建

```bash
npm run typecheck
npm test
npm run build      # 在 CI（GitHub Actions）执行
```