# 连接与管理远程环境

[中文首页](../README.md) · [Agent 与任务](../GUIDE.md) · [安全说明](../SECURITY.md)

GPU Roost 通过本机的 SSH 连接访问 Linux 开发机。Docker 命令和 kubectl 都在这台开发机上运行。使用已有配置即可，无需把 kubeconfig 复制到电脑上。

## 使用前

| 目标 | 所需环境 |
| --- | --- |
| 本机 | macOS、Orca 1.4.309 或更新版本、Node.js 22.13+、系统 OpenSSH |
| SSH 主机 | 可登录的 Linux 主机和 POSIX sh。交互终端优先使用 util-linux 的 script |
| Docker | SSH 用户有权执行 docker ps 和 docker exec，目标容器提供 sh |
| Kubernetes | 开发机有 kubectl、可信的 kubeconfig 和访问对应命名空间的权限 |
| GPU 查询 | 主机身份需要可读的 Linux machine-id，缺失时可回退到 DMI product UUID。GPU 遥测需要 nvidia-smi |

## 安装和权限

进入含 `orca-plugin.json` 的目录。如果当前终端找不到 Orca CLI，可先运行第一行。

```sh
export PATH="/Applications/Orca.app/Contents/Resources/bin:$PATH"
orca plugin inspect . --json
orca plugin install "$PWD" --json
```

Orca 返回 `approval_required` 时，核对来源、版本、权限和指纹。确认信任后，按 Orca 给出的命令安装。通过本地目录安装时插件标识为 `local.gpu-roost`。从 Git 仓库安装时，以安装结果中的 `pluginKey` 为准。

| 授权 | 用途和范围 |
| --- | --- |
| `trusted-worker` | Node.js 以本机用户权限运行，读取 SSH 配置、管理本地清单并调用 OpenSSH |
| `workspace:read` | 确认工作区在本机。授权也允许读取项目、工作区、终端和 Agent 状态 |
| `terminal:send` | 当前代码只创建新终端。授权范围还包括在终端内发送命令和关闭部分终端 |

在 Orca 的本地工作区打开右侧「GPU Roost」。打开「设置 → Agent 接入」，安装命令入口、测试本机 MCP，按需安装 Codex 或 Claude Code 技能。插件自带 CLI，无需全局安装。希望在其他目录使用 `gpu-roost` 时，可在源码目录运行 `node bin/link-cli.mjs`，并确保 `~/.local/bin` 在 PATH 中。从 Git 仓库安装时，给该脚本传入安装结果里的完整插件标识。脚本会保留已有的不同入口。

Orca 会向本机 Agent 提供 `gpu-roost` MCP 服务。它通过 `gpu-roost mcp` 启动，需先链接 CLI 并确保 Orca 能找到该命令。新目标默认关闭 Agent 访问。仅使用侧栏时可以关闭 MCP。详见[授权说明](../GUIDE.md#控制-agent-的访问)。

## 在侧栏添加环境

1. **物理机**。从 SSH 配置批量导入，或手动输入 SSH 别名或 `user@host`。如果显示未连接，在终端中登录后刷新侧栏。在列表中展开 GPU 查看显存和计算利用率。
2. **Docker**。在 Docker 页点加号，选择已登录的主机，再获取运行中的容器。也可手动填写容器名或 ID。使用同名替代容器前请重新验证。
3. **K8s**。在「管理集群」中添加集群，填写 SSH 主机上的 kubeconfig 绝对路径，读取上下文并确认命名空间。点「添加 Pod」，从列表中选择具体容器。发现和校验需 list、get Pod，执行命令需 create pods/exec，读取日志需 get pods/log。
4. **Agent**。点环境名称，在详情页授权或设为当前本地工作区的默认环境。默认绑定不会授予访问权限。
5. **分享示例**。首次使用页的「查看示例」只展示虚构数据。真实截图、日志和清单可能包含私有数据，详见 [SECURITY.md](../SECURITY.md)。

### 如何看读数

<img src="../assets/sidebar.png" width="380" alt="虚构的八卡主机。0 号卡显存占用 86%，计算利用率 94%，下方显示本地申请信息。">

上图中，0 号卡旁边的点表示有本地申请。申请不代表进程正在运行。显存占用高但计算利用率低时，进程可能仍持有模型或等待输入，请先核对任务和申请。

## SSH 连接复用

GPU Roost 通过 OpenSSH ControlMaster 让同一本机账户下的侧栏、命令行和 MCP 共用一条已认证的 SSH 连接。导入主机后看物理机列表即可判断是否需要登录。

- **已连接，标有「共享 SSH」**。主连接使用 SSH 配置中的 `ControlPath`。即使你在安装插件前就已通过终端登录，GPU Roost 也可以直接复用它。插件不会关闭共享连接。
- **已连接，没有共享标记**。GPU Roost 使用专用连接。可用 `gpu-roost disconnect 主机名` 关闭。
- **未连接**。点「登录」，按提示完成密钥、密码或多因素认证。没有可用的 `ControlPath` 时，插件自动创建专用连接，无需改动 `~/.ssh/config`。

新建主连接设置 8 小时空闲保留和 30 秒保活，连续 3 次无响应会断开。已有连接沿用原设置。8 小时指空闲保留时间，网关或服务器可能提前断开连接。GPU Roost 不保存密码或验证码。连接有效时通常无需重复认证，断开后再次登录仍遵循原认证流程。Agent 权限需要按目标另行开启。

## 连接与代理

列表可见时，展开的 GPU 读数约每 30 秒更新一次。读取失败后请手动刷新。刷新会查询 SSH 连接、已保存容器和 Pod 的运行状态，并更新已展开的 GPU 读数。容器内的 nvidia-smi 只查询可见设备，设备读数可能包含其他任务。移除清单项只影响本机记录，移除上级目标前需先移除下级目标。

在物理机详情中查看「连接方式」。GPU Roost 通过 `ssh -G` 读取当前配置，显示直连、`ProxyJump` 或 `ProxyCommand`。登录后点「验证连接」可核对远端主机名、用户名和工作目录。若配置了 `ProxyCommand`，而关闭终端会导致代理断开，可在编辑页开启「让代理进程在关闭终端后继续运行」。需要交互式密码时请关闭此选项。

### 修改 SSH 配置后

插件首次看到可用的共享连接时，会记录目标主机、用户、端口和代理配置的摘要。此后，如果同一个共享套接字对应的配置发生变化，插件会停止复用并提示你重建连接。先确认其他会话和任务不再依赖这条连接，再通过终端重建并刷新。插件专用连接按目标与代理配置分开管理，旧连接可保留至空闲超时。

「连接方式」显示当前配置。OpenSSH 无法通过主连接检查还原首次检测前的连接路径。跳板机别名背后的配置或代理脚本内容变化也可能无法检测。如果不确定，请先重建连接，再验证远端身份。

## 从终端管理环境

以下为所有者命令。Agent 应使用 MCP 或 `gpu-roost agent`。示例名称需先添加。若未链接命令，将 `gpu-roost` 替换为 `node /绝对路径/bin/gpu-roost.mjs`。

```sh
gpu-roost list --json
# 仅在尚未添加该主机时执行下一行，地址需换成真实地址
gpu-roost add gpu dev@compute.example.org
gpu-roost connect gpu
gpu-roost containers gpu
gpu-roost docker lab gpu container-name /work
gpu-roost check lab
gpu-roost shell lab
gpu-roost exec lab -- nvidia-smi
gpu-roost exec lab --cwd /tmp -- sh -c 'pwd && hostname'
gpu-roost run lab -- sh -c 'echo start && sleep 10 && echo done'
gpu-roost jobs lab
gpu-roost logs lab 任务ID
```

在已添加的开发机 `gpu` 上使用已有配置，下面的路径、上下文、命名空间和 Pod 名称均为示例。仅收藏自己有权使用的容器。

```sh
gpu-roost contexts gpu /work/training/config
gpu-roost cluster training gpu /work/training/config lab-context lab-ns
gpu-roost pods training --json
gpu-roost workloads training
gpu-roost templates training
gpu-roost pod trainer training train-0 worker /work
gpu-roost check trainer
gpu-roost gpu trainer
gpu-roost pod-logs trainer
gpu-roost exec trainer -- pwd
gpu-roost shell trainer
```

每次查询和执行都在开发机显式指定 kubeconfig、上下文和命名空间。插件不切换默认上下文，不下载 kubeconfig。`workloads` 列出 StatefulSet 和 Job，`templates` 仅列出配置同目录的 YAML 文件名。Pod 列表按普通容器逐行显示。收藏会固定 Pod UID，每次执行或读日志前重新核对，发现重建时请在侧栏核对新 Pod 并确认重新绑定。校验与执行是两次 API 请求，期间仍可能重建。共享命名空间中的可见性不代表使用授权。

前台命令按参数逐项传递，管道和重定向请显式使用 `sh -c`。部分 SSH 网关可能合并标准错误与标准输出，插件通过随机后缀取回实际退出码。断线导致退出码丢失时会报告错误，不会重试原命令。

## 遇到问题

| 现象 | 排查方法 |
| --- | --- |
| 添加后仍显示未连接 | 先点登录，完成密码或双因素认证。回到列表刷新，再用 `gpu-roost check gpu` 验证。 |
| 终端可用，但看不到 GPU | 在同一目标运行 `gpu-roost exec gpu -- nvidia-smi`。如果是在容器里，请把 `gpu` 换成容器别名，确认该容器能看到设备。 |
| Pod 已重建 | 在 Pod 详情选择编辑，点「检查 Pod 是否重建」。核对新旧 UID，确认绑定并保存，再单独授权。找不到同名容器时重新添加。 |
| 本机 MCP 测试成功，Agent 仍没有工具 | 确认 Orca 的 PATH 能找到 `gpu-roost`，检查客户端是否启用 `gpu-roost`，然后重新加载客户端。测试本机 MCP 只验证服务端。 |
| `discover` 返回空列表 | 检查具体环境的 Agent 权限及客户端的 `--only` 设置。主机授权不会传给容器。 |
| 后台任务启动后连接中断 | 先运行 `gpu-roost jobs lab`，核对任务 ID 和日志，再决定是否重试。 |

## 数据和卸载

| 位置 | 内容 |
| --- | --- |
| 本机 `~/.config/gpu-roost/targets.json` | SSH 地址、环境配置、容器标识与授权。不保存 SSH 密码或私钥。 |
| 本机 `~/.config/gpu-roost/ssh-routes/` | 共享套接字与连接配置的摘要，不保存代理命令原文。 |
| 本机 `~/.config/gpu-roost/projects/` | 本地项目与默认环境的绑定。 |
| 本机 `~/.config/gpu-roost/claims.sqlite3` | GPU 申请记录。快捷申请凭据位于相邻的 `claims.sqlite3.receipts/`。 |
| 远端 `~/.local/state/gpu-roost/jobs/` | 按环境配置分组的任务状态和日志。共享远端账户时，请留意日志可见范围。 |

本地目录安装的插件可用 `orca plugin uninstall local.gpu-roost --json` 卸载。其他来源请用安装结果中的 `pluginKey`。卸载前可先核对运行中的实验并释放不用的申请。卸载不会停止远端任务或关闭共享 SSH 连接。

如需清理本地清单、`~/.local/bin/gpu-roost` 和可选技能，先确认文件归属并备份需要保留的配置。远端任务日志需要单独清理。分享问题时可用 `gpu-roost list --summary` 提供统计信息，避免发送真实清单或凭据。
