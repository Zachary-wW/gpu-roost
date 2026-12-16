# Remote Fleet · 远程机器

在 Orca 侧栏管理开发机、Docker 和 Kubernetes。终端、脚本和本地 Agent 共用一份目标清单。通过系统 OpenSSH 连接，无需在远端部署新服务。

**Remote Fleet** is an Orca sidebar and CLI for SSH hosts, Docker containers and Kubernetes Pods. The interface is in Chinese. On macOS, open a local workspace, review the [permissions and data boundaries](SECURITY.md), and run `orca plugin install "$PWD" --json` from the extracted folder. Review the approval prompt before enabling the plugin. Try `node bin/oremote.mjs --help` to use the CLI independently.

[使用指南](GUIDE.md) 包括项目默认目标、Agent 授权、GPU 看板与预约、跨会话任务、调度和文件同步。

## 使用前

| 目标 | 所需环境 |
| --- | --- |
| 本机 | macOS、Orca 1.4.309 或更新版本、Node.js 22、系统 OpenSSH |
| SSH 主机 | 可登录的 Linux 主机和 POSIX sh。交互终端优先使用 util-linux 的 script |
| Docker | SSH 用户有权执行 docker ps 和 docker exec，目标容器提供 sh |
| Kubernetes | 开发机有 kubectl、可信的 kubeconfig 和访问对应命名空间的权限 |
| GPU 查询 | GPU 查询和选卡需要目标环境提供 nvidia-smi |

## 安装

解压源码包，进入含 `orca-plugin.json` 的目录。如果当前终端找不到 Orca CLI，可先运行第一行。

```sh
export PATH="/Applications/Orca.app/Contents/Resources/bin:$PATH"
orca plugin inspect . --json
orca plugin install "$PWD" --json
```

Orca 返回 `approval_required` 时，核对来源、版本、权限和指纹。确认信任后，按 Orca 给出的命令安装。通过本地目录安装时插件标识为 `local.remote-fleet`。从 Git 仓库安装时，以安装结果中的 `pluginKey` 为准。

| 授权 | 用途和范围 |
| --- | --- |
| `trusted-worker` | Node.js 以本机用户权限运行，读取 SSH 配置、管理本地清单并调用 OpenSSH |
| `workspace:read` | 确认工作区在本机。授权也允许读取项目、工作区、终端和 Agent 状态 |
| `terminal:send` | 当前代码只创建新终端。授权范围还包括在终端内发送命令和关闭部分终端 |

在 Orca 的本地工作区打开右侧「远程机器」。插件自带 CLI，无需全局安装。希望在其他目录使用 `oremote` 时，可在源码目录运行 `node bin/link-cli.mjs`，并确保 `~/.local/bin` 在 PATH 中。从 Git 仓库安装时，给该脚本传入安装结果里的完整插件标识。脚本会保留已有的不同入口。

Orca 会向本机 Agent 提供 `remote-fleet` MCP 服务。它通过 `oremote mcp` 启动，需先链接 CLI 并确保 Orca 能找到该命令。新目标默认关闭 Agent 访问。仅使用侧栏时可以关闭 MCP。详见[授权说明](GUIDE.md#控制-agent-的访问)。

## 第一次连接

1. **添加主机**。从 `~/.ssh/config` 选取一个 Host，或输入 SSH 别名或 `user@host`。保存后点「登录」，完成认证再刷新，点「验证」核对主机、用户和工作目录。配置里的 Include 和通配符规则交给 OpenSSH 处理。
2. **进入 Docker**。在主机详情点「发现容器」，选择容器、填写别名和可选的容器内目录，保存后即可从首页进入。容器以名称或 ID 定位，使用同名替代容器前请重新验证。
3. **进入 Pod**。在主机详情点「添加集群」，填写开发机上的 kubeconfig 绝对路径，读取上下文，核对命名空间后保存。点「发现 Pod」搜索并收藏具体容器。首页显示收藏数，集群页显示最近查询的运行状态。发现和校验需 list、get Pod，执行命令需 create pods/exec，读取日志需 get pods/log。
4. **分享示例**。点「查看示例清单」只展示虚构目标，连接和编辑操作停用。截图时请裁掉其他工作区内容。诊断时可用 `oremote list --summary` 查看数量。常规列表、真实截图、日志和清单可能包含私有数据，详见 [SECURITY.md](SECURITY.md)。

## 连接与迁移

刷新只查询 SSH 配置及主连接状态。SSH 已连接仍需单独确认容器和 Pod。优先使用现有 ControlPath，未配置时使用专用套接字。新建主连接设置 8 小时空闲保留和 30 秒保活，连续 3 次无响应会断开。插件不会关闭共享连接。移除清单项只影响本机记录，移除上级目标前需先移除下级目标。

代理由用户的 OpenSSH 配置管理。关闭终端导致代理断开时，可在主机编辑页开启「让代理进程独立于终端运行」。需要输入终端密码时请关闭。旧版曾显式指定专用代理的条目需先备份清单，在 SSH 配置中迁移并验证代理，然后移除对应主机上原来的 `relay` 标记。插件会拒绝静默改走直连。

## 终端与本地 Agent

在 Orca 本地 Codex 会话、普通终端或脚本中使用相同的目标名。示例名称需先添加。若未链接命令，将 `oremote` 替换为 `node /绝对路径/bin/oremote.mjs`。

```sh
oremote list --json
oremote add gpu dev@compute.example.org
oremote connect gpu
oremote containers gpu
oremote docker lab gpu container-name /work
oremote check lab
oremote shell lab
oremote exec lab -- nvidia-smi
oremote exec lab --cwd /tmp -- sh -c 'pwd && hostname'
oremote run lab -- sh -c 'echo start && sleep 10 && echo done'
oremote jobs lab
oremote logs lab 任务ID
```

在已添加的开发机 `gpu` 上使用已有配置，下面的路径、上下文、命名空间和 Pod 名称均为示例。仅收藏自己有权使用的容器。

```sh
oremote contexts gpu /work/training/config
oremote cluster training gpu /work/training/config lab-context lab-ns
oremote pods training --json
oremote workloads training
oremote templates training
oremote pod trainer training train-0 worker /work
oremote check trainer
oremote gpu trainer
oremote pod-logs trainer
oremote exec trainer -- pwd
oremote shell trainer
```

每次查询和执行都在开发机显式指定 kubeconfig、上下文和命名空间。插件不切换默认上下文，不下载 kubeconfig。`workloads` 列出 StatefulSet 和 Job，`templates` 仅列出配置同目录的 YAML 文件名。Pod 列表按普通容器逐行显示。收藏会固定 Pod UID，每次执行或读日志前重新核对，发现重建时须移除旧收藏并重新选择。校验与执行是两次 API 请求，期间仍可能重建。共享命名空间中的可见性不代表使用授权。

前台命令按参数逐项传递，管道和重定向请显式使用 `sh -c`。部分 SSH 网关可能合并标准错误与标准输出，插件通过随机后缀取回实际退出码。断线导致退出码丢失时会报告错误，不会重试原命令。

后台任务借助 Linux nohup。启动后会返回任务 ID，可用「后台任务」查看最近 50 条记录和日志末尾。数据位于远端当前用户的 `~/.local/state/remote-fleet/jobs/`，按目标配置分组，目录权限由 umask 077 限制。只显示本工具启动的任务。进程状态通过 PID 估计，遇到重启或 PID 复用请核对日志。容器销毁、宿主机重启或系统清理进程会中止任务。日志留在远端，需按需清理。不要在命令行参数中放入密钥。

## 数据和卸载

默认清单位于本机 `~/.config/remote-fleet/targets.json`，保存别名、地址、可选端口、目录、远端配置路径、上下文、命名空间、Pod 名称、UID 和容器名，不保存密码或私钥。插件不改写 ~/.ssh/config，也不接管 Orca 原生 SSH 环境、文件浏览器、内置隧道或其他应用的终端或 Agent 会话。本地目录安装的版本可运行 `orca plugin uninstall local.remote-fleet --json` 卸载。从 Git 仓库安装时请用实际的插件标识。本地命令入口和清单需另行移除，已有共享 SSH 连接和远端任务保留。

## 开发验证

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
npx --yes --package typescript@5.9.3 tsc -p .
```

## 打包

运行 `python3 tools/package.py`（Python 3.9+）。脚本只收录列明的源码、测试和文档，检查部分凭据及路径特征，并在 `dist/` 生成 ZIP 和打印 SHA-256。发布前还要人工审阅最终内容、作者信息、授权范围及许可证。脚本不会创建仓库或上传文件。
