<p align="center">
  <img src="assets/icon.png" width="88" alt="">
</p>

<h1 align="center">GPU Roost</h1>

<p align="center"><strong>一次登录，多个 Agent 复用 SSH 连接跑 GPU 实验。</strong></p>
<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#第一次连接">第一次连接</a> ·
  <a href="#接入-agent">接入 Agent</a> ·
  <a href="GUIDE.md">使用指南</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/workflow-dark.png">
    <img src="assets/workflow-light.png" width="1094" alt="从左到右依次是首次添加环境、查看四张 A100 的显存和计算利用率、设置单台机器的 Agent 权限">
  </picture>
  <br>
  <sub>添加环境 → 展开 GPU → 按环境授权。截图使用虚构数据。</sub>
</p>

训练代码在远端，Agent 在本地。你可以在侧栏选好机器，设为项目默认环境，再授权 Agent 检查代码版本、启动测试。换一个会话，仍能用任务 ID 查看日志。

**[SSH 连接复用](docs/connections.md#ssh-连接复用)**。如果终端已建立可复用的 OpenSSH 主连接，导入主机就能看到「共享 SSH」。没有配置 ControlMaster 也可以直接点「登录」。连接有效期间，Orca 侧栏、`gpu-roost` 命令行和获授权的 MCP 客户端都能复用它，远端无需安装额外服务。

支持 SSH 直连、`ProxyJump` 跳板机和 `ProxyCommand` 代理。物理机详情会显示当前连接配置和复用方式。[更改 SSH 配置后如何检查连接](docs/connections.md#修改-ssh-配置后)

## 安装

[下载 GPU Roost v1.0.0](https://github.com/Zachary-wW/gpu-roost/releases/download/v1.0.0/gpu-roost-1.0.0.zip)，解压后进入 `gpu-roost` 目录。

本机需要 **macOS、Orca 1.4.309 或更高版本、Node.js 22.13+ LTS 和 OpenSSH**。在包含 `orca-plugin.json` 的目录中运行以下命令。

```sh
orca plugin inspect . --json
orca plugin install "$PWD" --json
```

如果终端找不到 `orca`，先运行 `export PATH="/Applications/Orca.app/Contents/Resources/bin:$PATH"`。如返回 `approval_required`，核对插件来源、权限和指纹，再按 Orca 给出的命令确认安装。插件以本机账户运行，可读取工作区信息和操作终端，详见[权限与数据说明](SECURITY.md)。

打开 Orca **本地工作区 → GPU Roost**。手边没有服务器时，点首次使用页的 **查看示例**，可以直接试用三类环境和 GPU 视图。

## 第一次连接

1. 选 **SSH 物理机**，从 `~/.ssh/config` 导入主机，或手动填写地址。给它取一个简短的名称，例如 `gpu-east`。项目已在远端时，可填写远端工作目录。
2. 如果显示未连接，点 **登录**，在终端完成认证后刷新侧栏。已连接时直接展开机器名下的 **GPU**。圆条表示显存占用，右侧数字表示计算利用率。悬停可看已用和总显存。
3. 点机器名称可以打开终端、查看后台任务，或设为当前工作区的默认环境。**设为默认不会授予 Agent 权限。**

| 实验在哪里跑 | 如何添加 | GPU 视图 |
| --- | --- | --- |
| SSH 物理机 | 从 SSH 配置批量导入，或填写地址 | 主机上可识别的 GPU |
| Docker 容器 | 在已登录的主机上勾选运行中的容器 | 容器内可见的 GPU |
| Kubernetes Pod | 选择远端 kubeconfig、上下文和命名空间，再选 Pod 和容器 | 所选容器内可见的 GPU |

GPU 默认折叠。列表可见时，已展开的读数约每 30 秒更新一次，可在设置里关闭。容器内的编号可能与宿主机不同，设备读数可能包含其他进程的用量。详见[连接要求、Pod 重建和故障排查](docs/connections.md)。

## 接入 Agent

1. 在 **GPU Roost → 设置 → Agent 接入** 安装 `gpu-roost` 入口，运行 **测试本机 MCP**。Codex 和 Claude Code 的[技能](skills/gpu-roost/SKILL.md)按需安装。
2. 在 **Orca → 设置 → MCP servers → From plugins** 为需要的客户端启用 `gpu-roost`。让客户端重新加载工具。
3. 打开 `gpu-east` 详情，把 **Agent 权限** 从「关闭」改为「只读」。用下面的提示验证当前会话能看到什么。

> 用 gpu-roost 的 discover 列出我授权的环境。只检查 gpu-east，告诉我每张卡的显存占用、计算利用率和已有任务。先不要运行命令。

确认环境正确后，仅在需要执行命令的目标上开启「允许执行」。所有接入同一服务的客户端共享这些授权。例如，远端项目已经准备好时，可以这样交代任务。

> 在 gpu-east 核对工作目录和 Git 提交，先报告与本地的差异。确认一致后，在我指定的 1 号卡上后台运行 python -m pytest -q。返回任务 ID，完成后给出退出状态和失败日志。

只读访问也能读取任务日志。执行权限允许以远端账户运行任意命令。上述限制适用于 MCP 和 `gpu-roost agent`，拥有本机 Shell 权限的程序仍可直接使用 SSH。参见[按客户端限制目标和权限](GUIDE.md#控制-agent-的访问)。

## 在终端跑一次实验

下面使用同一台 `gpu-east`。先确认远端目录已有代码和依赖，且你有权使用指定设备。本地改动需要[显式同步](GUIDE.md#从本地同步文件)。

```sh
gpu-roost check gpu-east
gpu-roost gpu gpu-east
gpu-roost exec gpu-east -- git rev-parse --short HEAD
gpu-roost run gpu-east --label smoke -- env CUDA_VISIBLE_DEVICES=1 python -m pytest -q
```

记下最后一条命令返回的任务 ID。即使换了终端，也可以查到任务状态和日志。将 `JOB_ID` 替换为实际值。

```sh
gpu-roost jobs gpu-east
gpu-roost logs gpu-east JOB_ID
```

多个本地会话共用机器时，可以先[申请 GPU](GUIDE.md#申请和释放-gpu)，记录用途与到期时间。申请只在共用本地数据库的会话间检查冲突。它不会锁定远程设备、排队或自动选卡。

## 文档与开发

| 想了解什么 | 从这里开始 |
| --- | --- |
| SSH 代理、Docker、K8s、排错与卸载 | [连接指南](docs/connections.md) |
| 绑定工作区、MCP、GPU 申请、任务与同步 | [使用指南](GUIDE.md) |
| 本地数据、远端权限、问题报告 | [安全说明](SECURITY.md) |
| 代码结构、自动化测试、生成示例截图 | [开发指南](CONTRIBUTING.md) |
| 近期改动 | [变更记录](CHANGELOG.md) |

GPU Roost 使用 [MIT 许可证](LICENSE)。
