# 用 GPU Roost 跑实验

[中文首页](README.md) · [连接与排错](docs/connections.md) · [安全说明](SECURITY.md)

以下示例假设你已经登录 SSH 主机 `gpu-east`，并把其中一个 Docker 容器保存为 `lab`。两者都是虚构别名。未安装命令入口时，可以把 `oremote` 换成 `node /源码目录/bin/oremote.mjs`。

## 给项目绑定默认目标

在本地项目根目录执行。

```sh
oremote bind lab
oremote which
oremote check .
```

子目录沿用最近的父目录绑定。`.` 代表绑定的目标。MCP 的 `discover` 使用服务进程的工作目录判断首选目标，客户端的启动目录可能不同。绑定保存在用户目录里，不会向 Git 项目写入地址。要移除绑定，在创建它的目录运行 `oremote unbind`。绑定本身不授权。

## 控制 Agent 的访问

新添加的环境默认对 Agent 隐藏。可以在目标详情里选择「只读」「允许执行」或「关闭」。权限按具体主机或容器设置，子目标不继承。也可以从你自己的终端运行。

```sh
oremote access lab read
oremote agent discover
oremote agent gpu lab
oremote agent jobs lab
oremote access lab off
```

- `read` 允许查询目标名称、类型、SSH 状态、显卡、显存与利用率、任务和任务日志。日志可能含敏感信息。
- `execute` 额外允许以远端账户运行任意命令，包括后台命令。仅向可信客户端授予此权限。修改目标名称、地址、工作目录或上级配置后，请重新检查绑定和授权。
- `off` 阻止后续请求，已启动的任务继续运行。

插件向 Orca 声明名为 `remote-fleet` 的 stdio MCP 服务。先安装 CLI 入口，确认 Orca 启动的程序能找到 `oremote`。在 **设置 → MCP servers → From plugins** 检查该服务。客户端重新加载后可调用 `discover`。没有权限时它返回空清单。没有联网监听端口。

| Agent 想做什么 | MCP 工具 | 需要的权限 |
| --- | --- | --- |
| 找到可用环境与项目默认目标 | `discover` | 只列出已授权的环境 |
| 查看显存、任务、日志 | `gpu`、`jobs`、`logs` | 目标只读 |
| 前台运行或启动后台任务 | `exec`、`run` | 目标允许执行 |
| 查询 GPU 申请 | `claims_list`、`claims_get` | 对应主机只读 |
| 申请、续期、释放 GPU | `claims_acquire`、`claims_renew`、`claims_release` | 对应主机允许执行 |

Pod 申请还需要对应 Pod UID 和容器的授权。前台命令使用 `argv` 数组，适合短命令。长任务用 `run`。如果没有收到确定的启动结果，先检查任务列表，避免重复启动。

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

## 申请和释放 GPU

`oremote gpu` 和 MCP `gpu` 指定主机时返回主机快照，指定容器时只返回容器内可见的设备。MCP 省略名称时只查询明确授权的物理机。显存以字节保存，利用率标明为设备范围。缺少硬件身份的 GPU 不进入精确 claim。读取结果不排序设备，也不把低利用率当成使用权。

在同一个会话中，用物理机上的设备编号申请和释放。用实际的申请 ID 替换 CLAIM_ID。默认不可中断，凭据保存在本机。申请只协调共用本地数据库的会话，其他机器和用户仍可使用这些 GPU。

```sh
oremote claim gpu-east --gpus 0,1 --duration 2h --purpose "训练测试"
oremote claims list
oremote release CLAIM_ID
```

### 按硬件身份申请与续期

快捷命令只接受物理机上的 GPU 编号。需要续期或指定 Pod 时，可使用下面的完整接口。把示例中的主机键和 GPU UUID 换成当前快照里的值。

每次申请都要明确时长。可以重复使用 `--target` 指定多张卡，类型为 `host_gpu` 或 `pod_gpu`。只要有一张卡存在冲突，或无法确认是否指向同一设备，整组申请都会失败。

```sh
oremote claims acquire --target '{"kind":"host_gpu","hostKey":"hst:...","gpuUuid":"GPU-..."}' \
  --duration-ms 1800000 --purpose training --interruptible false --idempotency task-42-1
oremote claims list
oremote claims get CLAIM_ID
oremote claims renew --claim CLAIM_ID --capability CAPABILITY --generation 1 \
  --duration-ms 1800000 --purpose training --interruptible false --idempotency task-42-2
oremote claims release --claim CLAIM_ID --capability CAPABILITY --generation 2 \
  --duration-ms 1 --purpose training --interruptible false --idempotency task-42-3
```

`claims acquire` 会返回私密凭据 `capability`。续期或释放时需使用原申请身份、该凭据和最新的 `generation`。请勿把真实凭据贴到聊天或问题报告里。过期后需要重新申请。

当 Pod 与物理卡的对应关系无法确认时，申请会返回 `unknown_overlap`。无论申请是否成功，都不会启动、停止或抢占远端进程。

## 交接后台任务

```sh
oremote run lab --label build -- sh -c 'echo started && sleep 2 && echo done'
oremote tasks
oremote jobs lab
oremote logs lab JOB_ID
```

后台命令通过远端的 `nohup` 启动。容器销毁或主机重启都可能中止任务。进程状态通过 PID 估计，遇到 PID 复用时请核对日志。

从另一会话运行 `oremote tasks` 或 `oremote jobs lab` 找到任务并查看日志。每个目标最多显示 50 条，时间来自远端。仅显示本工具启动的任务。日志目录按目标配置摘要区分，即使多个目标共享同一用户目录。改名或修改目标配置可能使旧记录不再显示。旧版未分组记录可由所有者运行 `oremote jobs lab --legacy` 和 `oremote logs lab JOB_ID --legacy` 查看。

## 从本地同步文件

在可信 Git 工作区的根目录运行。目标需要 Python 3 和已存在、没有符号链接的非根绝对工作目录。先检查文件清单和内容。

```sh
oremote sync lab src/train.py
oremote sync lab src/train.py --apply
oremote sync lab src/train.py --apply --overwrite
```

默认只在本地预览。未列文件时选择符合规则的 Git 跟踪文件，读取当前磁盘内容，包括未提交更改。隐藏路径、符号链接和常见敏感文件名会被跳过或拒绝。检测无法识别所有秘密。不要在同步时并发修改本地目录。每次最多 2000 个文件、16 MiB。

`--apply` 允许新增文件，额外使用 `--overwrite` 才会替换普通文件。文件模式为 0600 或 0700。只上传，不删除。逐文件原子写入，后续失败时先前写入仍保留。
