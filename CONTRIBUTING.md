# 开发 GPU Roost

[中文首页](README.md) · [使用指南](GUIDE.md) · [安全说明](SECURITY.md)

项目使用 Node.js 原生 ES 模块、内置 SQLite 和浏览器 DOM。运行插件不需要安装 npm 依赖或编译前端。开发环境使用 macOS、Node.js 22.13+ LTS 和 Python 3.9+。运行界面测试还需要 Chrome 和 Python Playwright。

## 入口与职责

| 想改什么 | 从哪里读起 |
| --- | --- |
| 插件注册、权限、面板与 MCP 入口 | [orca-plugin.json](orca-plugin.json) |
| 面板导航、列表状态、按需刷新 | [panel.js](src/ui/panel.js)、[panel.css](src/ui/panel.css) |
| 按钮、图标、GPU 读数与表单 | [controls.js](src/ui/controls.js)、[gpu-view.js](src/ui/gpu-view.js)、[forms.js](src/ui/forms.js) |
| 面板请求、终端、Agent 接入 | [worker.mjs](src/worker.mjs)、[setup.mjs](src/setup.mjs) |
| 环境清单、身份与工作区绑定 | [registry.mjs](src/registry.mjs)、[binding.mjs](src/binding.mjs) |
| 命令行与授权检查 | [gpu-roost.mjs](bin/gpu-roost.mjs)、[mcp.mjs](src/mcp.mjs)、[agent.mjs](src/agent.mjs) |
| SSH、容器、Pod 与后台任务 | [transport.mjs](src/transport.mjs)、[kube.mjs](src/kube.mjs)、[jobs.mjs](src/jobs.mjs) |
| GPU 采集、资源身份与申请 | [host-gpu.mjs](src/host-gpu.mjs)、[resource-contract.mjs](src/resource-contract.mjs)、[claim-service.mjs](src/claim-service.mjs)、[claims.mjs](src/claims.mjs) |

面板用 `orca.plugin.request` 访问 Worker。MCP 和 `gpu-roost agent` 通过同一个分发函数检查授权。普通 CLI 是所有者入口。新增 Agent 功能时要在分发层核对目标，不能依靠隐藏按钮限制操作。特别注意容器授权不能扩大到整台宿主机。

## 在本机验证

在仓库根目录运行。测试使用临时清单和模拟连接，不要求真实 GPU。

```sh
node --test tests/*.test.mjs
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install playwright
python3 tools/test-panel.py
python3 tools/test-forms.py
python3 tools/package.py --check
```

已有 Orca CLI 时，可再运行 `orca plugin check . --json` 和 `orca plugin test . --json`。这些检查无需重装当前使用的插件。

- 改界面时检查深浅主题、320 像素宽度、键盘操作和读数失败状态。新增文案时同步更新 [i18n.js](src/ui/i18n.js)。
- 改权限时覆盖未授权、只读、执行、撤销授权和目标重建。不能用真实凭据作为测试样例。
- 改后台任务时检查重复启动、退出状态、跨目标日志隔离和连接中断。
- 新增文件时同步维护 [源码清单](tools/package.py)。检查模式只读取文件，不生成 ZIP。

## 更新文档截图

中英文首页使用真实面板和[虚构环境](src/ui/demo.js)。浏览器测试和截图共享 [panel_fixture.py](tools/panel_fixture.py)，只允许读取本地界面文件。不要提交个人 Orca 截图。

```sh
python3 tools/readme-preview.py
ROOST_SCREENSHOT="$PWD/assets/sidebar.png" python3 tools/test-panel.py
```

脚本从清单中的侧栏图标路径生成彩色插件图标。检查两种语言的明暗截图是否完整，再核对中英文 README 的图片说明。提交问题时提供最小复现步骤、预期结果和实际结果。涉及授权或敏感数据的问题请按[安全说明](SECURITY.md)私下报告。
