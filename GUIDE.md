# 在不同会话间使用 Remote Fleet

以下示例使用已经保存的虚构目标 `lab` 和 `lab-alt`。将 `oremote` 换成源码目录下的 `node bin/oremote.mjs` 也可以运行。登录只需在本机终端或侧栏完成。看板、同步、调度和 Agent 请求都只使用已有 SSH 主连接。

## 给项目绑定默认目标

在本地项目根目录执行。

```sh
oremote bind lab
oremote which
oremote check .
```

子目录沿用最近的父目录绑定。`.` 代表绑定的目标。MCP 的 `discover` 使用服务进程的工作目录判断首选目标，客户端的启动目录可能不同。绑定保存在用户目录里，不会向 Git 项目写入地址。要移除绑定，在创建它的目录运行 `oremote unbind`。绑定本身不授权。

## 控制 Agent 的访问

默认所有目标隐藏。可以在目标详情里选择「设为只读」「允许执行」或「撤销授权」。权限按具体主机或容器设置，子目标不继承。也可以从你自己的终端运行。

```sh
oremote access lab read
oremote agent discover
oremote agent gpu lab
oremote agent jobs lab
oremote access lab off
```

- `read` 允许查询目标名称、类型、SSH 状态、显卡、选卡建议、任务和任务日志。日志可能含敏感信息。
- `execute` 额外允许以远端账户运行任意命令，包括后台命令。仅向可信客户端授予此权限。修改目标名称、地址、工作目录或上级配置后，请重新检查绑定和授权。
- `off` 阻止后续请求，已启动的任务继续运行。

插件向 Orca 声明名为 `remote-fleet` 的 stdio MCP 服务。先安装 CLI 入口，确认 Orca 启动的程序能找到 `oremote`。在 **设置 → MCP servers → From plugins** 检查该服务。客户端重新加载后可调用 `discover`。没有权限时它返回空清单。没有联网监听端口。

七个 MCP 工具为 `discover`、`gpu`、`pick`、`jobs`、`logs`、`exec` 和 `run`。命令参数通过 `argv` 数组传递。前台命令限时 12 秒，适合短文本输出。长任务用 `run`。请求结果不确定时先检查任务列表。工具不会自动同步、预约或调度。

希望把某个客户端进一步限制为只读并只展示 lab 时，关闭该客户端的通用服务，单独配置以下条目。命令路径可改为已安装入口的绝对路径。多个服务的权限互相独立。

```json
{
  "mcpServers": {
    "remote-fleet": {
      "command": "oremote",
      "args": ["mcp", "--read-only", "--only", "lab"]
    }
  }
}
```

**授权只约束 MCP 和 `oremote agent`。** 拥有本机 Shell 权限的程序可直接使用 SSH、普通 CLI 或编辑清单。需要强隔离时，应使用单独的系统账户和远端凭据，并限制客户端的本机工具。

## GPU 看板与预留

打开「GPU 看板」按目标显示 NVIDIA 显存和使用率。总数按 UUID 去重，同一张卡可能同时展示在宿主机和容器里。自动更新默认关闭。开启后可见面板在上一轮结束 15 秒后刷新。单个目标失败不会清空其他行。

```sh
oremote dashboard
oremote dashboard lab --watch
oremote pick --count 2 --min-free 16384 --max-util 10
oremote reserve lab --count 2 --min-free 16384 --minutes 30
```

`pick` 返回同一目标内可用显存总量最大的组合，显存相同时优先较低利用率。找不到时返回 `null`。默认选一张卡，利用率上限 10%，不设额外显存要求。低利用率不代表没有任务占用，设置 `--min-free` 前请核对所需显存，单位是 MiB。

`reserve` 在本机按 UUID 记录临时预留，默认 30 分钟。用返回的 token 运行 `oremote release TOKEN` 提前释放。只有使用相同本机用户目录和本工具的选卡操作会避开预留。其他机器、普通命令和集群调度器不受约束。

## 在候选目标中调度

以下第一行只选卡。第二行重新选卡，进行本地预留，把 GPU UUID 写入远端命令的 `CUDA_VISIBLE_DEVICES` 并启动后台任务。两次选择可能不同。只列出允许执行该命令的目标。需要固定主机时只提供一个名称。

```sh
oremote schedule lab,lab-alt --min-free 4096 -- printenv CUDA_VISIBLE_DEVICES
oremote schedule lab,lab-alt --min-free 4096 --apply -- printenv CUDA_VISIBLE_DEVICES
```

结果包含目标、卡、任务 ID 和预留 token。预留到期自动失效，不跟踪进程退出，也不自动续期。程序需自行遵守 CUDA 环境变量。任务结束后可提前释放。连接中断时先确认任务状态再重试。

## 交接后台任务

```sh
oremote run lab --label build -- sh -c 'echo started && sleep 2 && echo done'
oremote tasks
oremote jobs lab
oremote logs lab JOB_ID
```

从另一会话或「跨会话任务」里找到任务并查看日志。每个目标最多显示 50 条，时间来自远端。仅显示本工具启动的任务。日志目录按目标配置摘要区分，即使多个目标共享同一用户目录。改名或修改目标配置可能使旧记录不再显示。旧版未分组记录可由所有者运行 `oremote jobs lab --legacy` 和 `oremote logs lab JOB_ID --legacy` 查看。

## 从本地同步文件

在可信 Git 工作区的根目录运行。目标需要 Python 3 和已存在、没有符号链接的非根绝对工作目录。先检查文件清单和内容。

```sh
oremote sync lab src/train.py
oremote sync lab src/train.py --apply
oremote sync lab src/train.py --apply --overwrite
```

默认只在本地预览。未列文件时选择符合规则的 Git 跟踪文件，读取当前磁盘内容，包括未提交更改。隐藏路径、符号链接和常见敏感文件名会被跳过或拒绝。检测无法识别所有秘密。不要在同步时并发修改本地目录。每次最多 2000 个文件、16 MiB。

`--apply` 允许新增文件，额外使用 `--overwrite` 才会替换普通文件。文件模式为 0600 或 0700。只上传，不删除。逐文件原子写入，后续失败时先前写入仍保留。
