# 拾页项目状态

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

### 待验证事项

- 持证 CloakBrowser、真实 FlareSolverr 实例及和图书、九九藏书网线上站点的实机联调。
- 本机无 Docker CLI，镜像构建由 Draft PR 的 GitHub Actions 检查。
- ChatGPT 独立审查。
