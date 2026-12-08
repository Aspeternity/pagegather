# 拾页项目状态

## v0.3.0 · 2026-12-09

- 完整搜索分页和专项复核修复通过 PR #5 以 Merge Commit `aba4e65` 集成。合并文件树与最终审查 CI 一致，92 项通过、零失败、零跳过，包含真实 Chromium CDP、前端回归及 Docker 构建。[集成 PR](https://github.com/Aspeternity/pagegather/pull/5) · [审查 CI](https://github.com/Aspeternity/pagegather/actions/runs/48123623378)
- 应用和锁文件版本更新为 `0.3.0`。[CHANGELOG](../CHANGELOG.md) 记录用户可见变更。[GitHub Release](https://github.com/Aspeternity/pagegather/releases/tag/v0.3.0) 记录 `ghcr.io/aspeternity/pagegather:v0.3.0` 与 `ghcr.io/aspeternity/pagegather:latest` 的 Digest 和发布验证。

### 完整搜索分页

- 分页书源实现 `searchPage(query, continuation, { signal })`，返回 `books`、`totalCount` 和可选的 `nextPage`。既有 `search(query, { signal })` 书源继续返回一页。未知的站点总数显示为已加载数量。
- `/api/search` 为每个书源返回 `totalCount`、`pageResultCount`、`pageId`、`nextPageId`、`nextCursor` 和 `hasMore`。翻页需要原关键词、书源和游标。游标经过认证加密，绑定到书源和关键词，重启服务后重新搜索即可获取新游标。
- 2026-12-09 通过真实 CloakBrowser 核对「盗墓笔记」。首搜的 `type=站内`，站点结果区实际生成 `search.php?type=all&q=…&page=2`。沿该链接采集第一页 15 本、第二页 3 本，去重合计 18 本，末页无下一页。适配器校验链接的同源、搜索路径与关键词，并拒绝回退到上一页的响应。
- 前端按书源显示加载数量及站点总数，独立请求下一页并按书籍 ID 去重追加。翻页失败保留已有结果和游标，切换关键词或书源时取消旧请求并重置结果。前后端回归覆盖游标串用、独立翻页、重试、重复书目和迟到响应。[首页与末页回归截图](https://github.com/Aspeternity/pagegather/actions/runs/48123623378/artifacts/16196851163)
- 发布前复核确认并修复三处问题。搜索 HTTP 连接断开后，取消信号传入两个书源和现有采集引擎。真实 CDP 单并发测试验证取消后的下一笔搜索可立即取得名额，同时运行的目录读取保持独立。
- API 提供稳定的 `pageId` 和 `nextPageId`，浏览器按书源记录已到达的页面，遇到三页循环时结束翻页。稳定身份独立于游标的随机 IV，九九藏书网的首搜、默认第一页和实际分页地址按逻辑页归一。
- 九九藏书网核对最终地址的来源、搜索参数及预期页码，同时验证结果标题中的关键词和分页组件的页码，再判定结果及有效空页。实机复测「盗墓笔记」仍按站点链接加载 15 + 3 本，共 18 本，末页结束。

## v0.2.2 · 2026-12-08

- 九九藏书网多页搜索兼容修复通过 PR #4 以 Merge Commit `ed315ef` 集成。最终 PR CI 的文件树与合并文件树一致，66 项通过、零失败、零跳过，包含真实 Chromium CDP 与 Docker 构建。[集成 PR](https://github.com/Aspeternity/pagegather/pull/4) · [集成 CI](https://github.com/Aspeternity/pagegather/actions/runs/48090831248)
- 应用与锁文件版本更新为 `0.2.2`，变更记录见 [CHANGELOG](../CHANGELOG.md)。镜像 `ghcr.io/aspeternity/pagegather:v0.2.2` 与 `ghcr.io/aspeternity/pagegather:latest` 的 Digest 和发布验证记录见 [GitHub Release](https://github.com/Aspeternity/pagegather/releases/tag/v0.2.2)。

## 九九藏书网多页搜索兼容修复

- 普通 Chrome 实机观察到「盗墓笔记」的搜索标题声明 18 本，第一页的 `#right` 内有 15 张书卡，标题和 `ul.list_box` 之间是 `div.page`。按这份 DOM 结构构造的用例在 `v0.2.1` 复现异常搜索页。
- 列表仍绑定到 `#right` 中的搜索结果标题。定位时跳过中间的 `div.page`，遇到其他区块即停止。内部保留站点总数 `totalCount` 和当前页可解析的去重书籍数 `pageResultCount`，只有明确声明零本才返回空结果。
- 业务异常诊断区分 `search_heading_missing`（标题未匹配）、`search_list_missing`（结果列表缺失）和 `search_book_links_invalid`（列表无可解析的书籍链接）。
- 通过真实原生 fetch、CloakBrowser CDP 和本地独立 FlareSolverr 3.5.2 访问同一受控页面。三条路径各发出一次采集，均识别站点声明 18 本并返回第一页 15 本。第二页的 3 本由受控夹具独立验证解析。
- 独立线上复核收到 HTTP 403，随后普通 CloakBrowser 页面落到首页，未重新取得用户已观察到的搜索 DOM。线上下一页链接及参数仍待复核，方案按站点实际链接读取。

### 完整分页方案

- 当前书源每次返回一页书单，`/api/search` 每个书源只搜索一次，前端渲染单次响应。因此第二页虽可单独解析，当前拾页搜索没有取得和展示后 3 本的入口。
- 让适配器从当前搜索结果区的 `div.page` 提取真实下一页链接。验证同源、搜索路径及本次搜索参数，使用服务端生成并绑定书源和关键词的分页游标，防止把任意 URL 传给采集器。每次翻页沿用已选采集引擎和已有请求节奏、超时及挑战判定。
- API 保留 `books`，为有分页的书源附带总数、当前页结果数和下一页游标。前端在对应书源提供「加载更多」，按书源与书籍 ID 去重追加，显示已加载数和站点总数。切换关键词或书源时重置分页与在途响应。失败时保留已显示结果，重复游标或末页停止加载。
- 分页验收覆盖 18 本分两页、15 加 3 本按站点顺序展示、末页退出，以及跨域链接、重复书籍、翻页失败和请求切换。本轮交付单页解析修复及方案。

## v0.2.1 · 2026-12-08

- 九九藏书网搜索及镜像发布变更通过 PR #3 以 Merge Commit `ba160d2` 集成到 `main`，保留四个开发提交。合并文件树与最终 PR CI 一致。真实 Chromium CDP 全量测试 52 项通过，零失败、零跳过，Docker 构建通过。[集成 PR](https://github.com/Aspeternity/pagegather/pull/3) · [集成 CI](https://github.com/Aspeternity/pagegather/actions/runs/48080754613)
- 应用与 npm 锁文件版本为 `0.2.1`。镜像地址为 `ghcr.io/aspeternity/pagegather:v0.2.1` 和 `ghcr.io/aspeternity/pagegather:latest`，固定镜像的 Digest 和发布验证记录见版本说明。[GitHub Release](https://github.com/Aspeternity/pagegather/releases/tag/v0.2.1)

## v0.2.0 实机验收与九九藏书网专项修复

- 用户在 v0.2.0 实机观察到搜索经访问验证跳到普通首页，拾页仍等待约 60 秒并误报挑战。
- 在本地受控 HTTP 服务和真实 Chromium 下复现。原版对带常规 Cloudflare 路径标记的普通首页等待约 3 秒，耗尽测试预算后误报挑战。修复后同一链路约 0.3 秒返回普通终端页，真实挑战仍独立分类。
- 通用引擎按主框架导航绑定响应、DOM 和分类依据，出现明确的终端页即可按业务结果返回。九九藏书网继续使用现有搜索地址与 UTF-8 参数，只有确认普通同源首页且当前无访问验证、限流或预算耗尽时，才在原预算内进行一次正常搜索重试。
- 实机验证使用共享 CloakBrowser 的独立浏览器上下文。两轮搜索「都挺好」均在约 9.2 秒到达 `www.99csw.com` 首页，并在约 0.55 秒内完成正常重试，返回 1 条并匹配《都挺好》、作者阿耐。裸域实测 `307 → 403 → 200` 后仍停留在裸域首页，两站表单均指向各自同源的 `GET /book/search.php`，字段为 `s/type/q`。裸域实测为 UTF-8，公开搜索标识和站内选项与当前请求一致。保留既有 `www` 搜索域名。
- 线上搜索页面在主要结果列表前报告匹配数量。预期无匹配的对照词仍收到站点声明的非零结果。零匹配及同页推荐列表的区分由受控用例验证。
- 本地单测 35 项通过，默认跳过真实浏览器父测试。启用真实 Chromium 后 43 项通过，零跳过，覆盖同 URL 跨文档、空结果和异常页、重试与退避、取消及资源清理。本轮以 Draft PR 等待独立审查。
- 如站点要求人工验证，可在普通浏览器访问九九藏书网，完成站点提示后使用站内搜索。获得目录链接可使用拾页已有的目录链接导入入口，在线采集仍受该站点当前访问状态约束。

### 发布前复核

- 在 `ac2a53e` 复现了搜索 URL 下普通首页、推荐书单、无关空提示和空推荐列表被当成有效搜索响应的问题。搜索结果必须有实机观察到的站点结果标题和紧随其后的结果列表，只有明确的零计数才返回空结果。
- 当前响应的 `cf-mitigated: challenge` 优先于源码或渲染正文的业务校验。原生回退、FlareSolverr 与真实 CDP 均有对照用例，两个书源的直接读路径也遵守同一判据。[Cloudflare 响应头说明](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/)

### v0.2.1 镜像发布准备

- 版本标签推送通过 CI 后发布到 GHCR。正式版本从同一个镜像 Digest 更新版本标签和 `latest`，预发布只发布版本标签。串行发布并比较当前镜像的正式版本，防止旧版补发或工作流重跑回退 `latest`。
- README 默认使用 `ghcr.io/aspeternity/pagegather:latest` 部署，保留版本和 Digest 固定方式。正式发布的工作流会实际拉取两个标签并核对 Digest。
- 15 项受控用例通过，覆盖预发布、补发、重跑、部分发布恢复及异常响应。使用真实 Docker 和隔离仓库完成 6 组推送与拉取演练，确认正式版本的两个标签 Digest 一致，并验证预发布、旧版补发和重跑对 `latest` 的影响。

## v0.2.0 · 2026-12-08

- 正式集成 PR #2 以 Merge Commit `0dfed7a` 合入 `main`，保留独立复审通过的 `a0a2c5f` 及其完整开发历史。合并文件树与 CI 测试的文件树一致。[集成 PR](https://github.com/Aspeternity/pagegather/pull/2)
- 集成 CI 在 Linux 上使用真实 Chromium 完成 34 项测试，零失败、零跳过，Docker 镜像构建通过。[集成 CI](https://github.com/Aspeternity/pagegather/actions/runs/48028986512)
- 应用与 npm 锁文件版本为 `0.2.0`。版本标签 `v0.2.0` 对应镜像 `ghcr.io/aspeternity/pagegather:v0.2.0`，镜像 Digest 和发布说明见 [GitHub Release](https://github.com/Aspeternity/pagegather/releases/tag/v0.2.0)。
- 实机验收待验证持证 CloakBrowser、真实 FlareSolverr 实例及和图书、九九藏书网的线上采集。

## 2026-12-08 浏览器采集引擎专项修复

### 接力基线

- 接手时位于 `fix/browser-engine-lifecycle`，基线提交为 `ed60818`，工作区仅 `src/collection-engines.mjs` 有未暂存修改，暂存区为空。开发规范见 [README 的开发与发布章节](../README.md#开发与发布)。
- Gemini 已实现 CDP 导航响应队列、在途重定向跟踪、动态页面等待、原始响应优先、结构化错误和日志，以及 FlareSolverr 响应校验的主体。基线测试使用真实 Chromium 得到 22 项通过、1 项失败。失败项仍要求拒绝同源 302，与已确认的修复方案冲突。
- 专项审查以 `ed60818` 为基线。远端 `main` 缺少该快照及其依赖的本地提交，Draft PR 使用 `codex/browser-engine-baseline` 作为基分支，修复位于 `codex/browser-engine-lifecycle`。

### 本轮修改

- 保留 Gemini 已实现的响应状态机。补齐客户端跳转覆盖旧响应时的循环和超时判定、主框架和子资源的重定向处理、连接与页面初始化预算，以及取消后的有界清理。
- 和图书与九九藏书网复用现有搜索、目录和章节解析器校验业务正文。和图书的 `substep` 继续通过同源请求读取顺序令牌，九九藏书网复用访问挑战的 `Retry-After` 退避，普通 403 保留 HTTP 错误信息。
- FlareSolverr 以有效业务 HTML 优先，剥离 UTF-8 BOM，区分状态码或正文缺失、访问挑战、超时和普通 HTTP 错误。Cookie 直连复用与代理请求使用各自的剩余预算。
- 导航生命周期、最终响应判定与诊断字段参考 [SeekBell PR #46](https://github.com/Aspeternity/seekbell/pull/46) 和 [SeekBell PR #47](https://github.com/Aspeternity/seekbell/pull/47)。

### 验证证据

| 检查 | 结果 |
| --- | --- |
| 依赖安装 | Node.js 24.22.0，`npm ci` 成功 |
| 全量单元测试 | `npm test` 通过 26 项，真实 Chromium 测试按环境变量跳过 |
| 真实 Chromium CDP 回归 | Windows 无头 Chrome 158.0.8127.108，设置 `TEST_CHROMIUM` 后通过 31 项，含 CDP 父测试和 4 个子测试，零跳过 |
| 代码质量 | 仓库 27 个 JavaScript 文件均通过 `node --check`，`git diff --check` 通过 |

真实浏览器用例使用本地受控 HTTP 服务，覆盖同源 307 链、Cookie 同地址跳转、JS 和 POST 导航、慢速跳转及异步 DOM、保留原始正文、跨端口拦截、子框架与样式表、弹窗、终端 HTTP 状态和跳转循环、流式响应超限、调用方取消和超时，以及 CDP 页面回到基线。FlareSolverr 用例由受控 `/v1` 桩服务提供 API 响应。

专项修复提交 `9e2e848` 的 GitHub Actions 测试与 Docker 镜像构建已通过。项目所有者已确认 PR #1 的独立审查完成，认可本轮专项修复方向。[运行记录](https://github.com/Aspeternity/pagegather/actions/runs/48023751312)

## 发布前收尾

### 最终集成路径

收尾前核对了 `origin/main`（`e9b630f`）到 `codex/browser-engine-lifecycle`（`9e2e848`）的全部 12 个提交和 37 个文件差异。开发分支相对 `main` 为领先 12 个、落后 0 个提交。模拟合并生成的文件树与开发分支一致。

| 提交范围 | 包含的成果 |
| --- | --- |
| `645c3fb` 至 `31ecc8d`，10 个提交 | 书稿编辑和格式转换，书架工作区、搜索和阅读状态，导出选择与排版，沉浸式阅读、续读、连续切章、正文搜索和书签 |
| `ed60818` | 外置 CDP 与 FlareSolverr 引擎、按书源配置和自动回退、九九藏书网及回归基线 |
| `9e2e848` | 浏览器采集导航、响应生命周期和两个书源的业务判定修复 |

最终通过以 `main` 为基分支的集成 PR 合并完整的 `codex/browser-engine-lifecycle`，选用保留提交历史的合并方式。PR #1 继续以 `ed60818` 为专项审查基线。集成前重新对远端 `main` 检查祖先关系与完整差异。本轮在开发分支执行验证。[专项审查 PR](https://github.com/Aspeternity/pagegather/pull/1)

### CI、脱敏和读取预算

- GitHub Actions 安装锁文件对应的 Chromium 和系统依赖。测试前验证浏览器可执行文件，随后执行含真实 CDP 的全量测试和 Docker 镜像构建。有浏览器的 CI 步骤必须实际运行导航、状态、超时、取消和清理用例。[SeekBell 浏览器验证参考](https://github.com/Aspeternity/seekbell/blob/25651ef23796370fefbc8adb15f06a341e3aea8c/.github/workflows/ci.yml)
- 诊断保留导航阶段、HTTP 状态轨迹、站点来源、预期的媒体类型和浏览器错误代码。URL 凭据、路径、查询、片段、媒体参数及上游任意错误文本均从日志输出中脱敏。FlareSolverr 连接测试和搜索 API 使用固定的错误提示。
- HTML、顺序令牌、自动回退检查以及 CDP 读取继续使用现有 10 MiB 数据预算，按实际读取或解压后的字节累计。CDP 在将 DOM 传回 Node.js 前检查大小。FlareSolverr 在解析 JSON 前对传输封装做流式限制，预算计入 JSON 最坏转义膨胀和服务元数据，解码后的正文仍按 10 MiB 检查。
- 仍待持证 CloakBrowser、真实 FlareSolverr 实例及两个线上书源的实机联调。当前 GitHub Actions 验证结果见 [PR #1 检查](https://github.com/Aspeternity/pagegather/pull/1/checks)。
