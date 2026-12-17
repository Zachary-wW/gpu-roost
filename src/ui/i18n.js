const en = {
  容器: 'Container',
  工作目录: 'Working directory',
  设置: 'Settings',
  语言: 'Language',
  添加第一个环境: 'Add your first environment',
  'SSH 物理机': 'SSH host',
  数据已过期: 'Stale data',
  申请记录未知: 'Claims unavailable',
  申请截止: 'Claim ends',
  'Agent 接入': 'Agent setup',
  自动刷新: 'Auto refresh',
  '仅在展开时每 30 秒刷新': 'Refresh expanded devices every 30 seconds',
  申请人: 'Claim owner',
  到期时间: 'Expires',
  物理机: 'Hosts',
  'Kubernetes 集群': 'Kubernetes cluster',
  'Pod 容器': 'Pod container',
  'SSH 主机': 'SSH host',
  'Docker 容器': 'Docker container',
  关闭: 'Off',
  只读: 'Read only',
  允许执行: 'Allow execution',
  关闭提示: 'Dismiss',
  运行中: 'Running',
  已退出: 'Exited',
  已暂停: 'Paused',
  已创建: 'Created',
  重启中: 'Restarting',
  等待中: 'Pending',
  已完成: 'Completed',
  失败: 'Failed',
  查看原因: 'View issue',
  重新检查: 'Check again',
  连接方式: 'SSH route',
  连接复用: 'Connection reuse',
  直连: 'Direct',
  系统共享: 'Shared SSH',
  插件管理: 'Managed by GPU Roost',
  'SSH 配置已更改。请确认其他会话已结束，再从终端重建共享连接并刷新。': 'SSH settings changed. After other sessions finish, restart the shared connection in your terminal and refresh.',
  '无法读取 SSH 配置，请在终端用 ssh -G 检查主机别名和配置文件。': 'Cannot read SSH settings. Check the host alias and configuration with ssh -G in your terminal.',
  'SSH 主连接无响应，请重新登录。': 'The SSH master is unresponsive. Sign in again.',
  'SSH 连接已变化，请刷新。': 'SSH connection changed. Refresh the list.',
  'SSH 套接字路径过长': 'SSH socket path is too long',
  配置错误: 'Configuration error',
  'SSH 未连接': 'SSH disconnected',
  已连接: 'Connected',
  查询中: 'Checking',
  返回: 'Back',
  '正在读取连接…': 'Loading connections…',
  重试: 'Retry',
  未找到: 'Not found',
  'Pod 已重建': 'Pod replaced',
  状态未知: 'Status unknown',
  添加第一个计算环境: 'Add your first environment',
  '选择要进入的环境。添加后可单独设置 Agent 权限。':
    'Choose a target. Configure agent access after adding it.',
  '通过 SSH 主机连接集群，选择已有 Pod': 'Connect via SSH and select an existing Pod',
  从远程主机选择容器: 'Select a container on a remote host',
  '导入 SSH 配置或手动输入地址': 'Import SSH hosts or enter an address',
  使用指南: 'Guide',
  查看示例: 'Try demo',
  '示例 · 只读': 'Demo · Read only',
  退出示例: 'Exit demo',
  远程机器: 'GPU Roost',
  刷新: 'Refresh',
  添加: 'Add',
  资源类型: 'Resource type',
  未连接: 'Disconnected',
  全部状态: 'All states',
  全部集群: 'All clusters',
  全部主机: 'All hosts',
  搜索名称或地址: 'Search by name or address',
  搜索资源: 'Search targets',
  搜索: 'Search',
  管理集群: 'Clusters',
  '选择集群中的 Pod 和容器': 'Choose a Pod and container in your cluster',
  '选择 SSH 主机上的容器': 'Select a container on an SSH host',
  '从 SSH 配置导入或手动添加': 'Import from SSH config or add manually',
  没有匹配的资源: 'No matches',
  清除筛选: 'Clear filters',
  登录: 'Log in',
  默认: 'Default',
  '添加 Pod': 'Add Pod',
  'GPU 状态': 'GPU status',
  '正在读取 GPU…': 'Reading GPUs…',
  请重试: 'Try again',
  '未检测到 GPU': 'No GPUs detected',
  数据已过期: 'Stale data',
  申请记录未知: 'Claims unavailable',
  显存占用: 'Memory',
  计算: 'Load',
  未知: 'Unknown',
  显存未知: 'Memory unknown',
  编辑: 'Edit',
  已保存: 'Saved',
  '集群已添加，接下来选择 Pod。': 'Cluster added. Choose a Pod next.',
  '已添加。可在下方设置 Agent 权限。': 'Added. Set agent access below.',
  '已添加。打开终端登录后，返回列表刷新。': 'Added. Log in from the terminal and refresh the list.',
  添加集群: 'Add cluster',
  添加第一个集群: 'Add your first cluster',
  '共享 SSH': 'Shared SSH',
  '使用系统 SSH 配置中的连接。GPU Roost 不会关闭它。': 'This connection uses your SSH config. GPU Roost will leave it open.',
  连接服务器: 'Connect a server',
  '导入 SSH 主机或填写 user@host。已有共享连接时会自动复用。若显示未连接，点「登录」完成认证后刷新。':
    'Import an SSH host or enter user@host. GPU Roost reuses active shared connections. If disconnected, sign in and refresh.',
  'Docker 和 K8s': 'Docker and Kubernetes',
  '先登录宿主机。Docker 可直接发现运行中的容器。K8s 使用开发机上的 kubeconfig，选择上下文和命名空间后再添加 Pod。':
    'Log in to the host first. Discover running Docker containers or use its kubeconfig to select a context and namespace, then add a Pod.',
  'GPU 读数': 'GPU readings',
  '在列表中展开 GPU。圆条和旁边的百分比表示显存占用，右侧百分比表示计算利用率。编号旁的蓝点表示已有申请。容器只显示内部可见设备，读数可能包含其他进程的用量。':
    'Expand GPU. The bar shows memory use and the right column shows compute utilization. Blue dots indicate claims. Containers see only visible devices. Readings may include other processes.',
  '让 Agent 使用': 'Agent access',
  '在环境详情中开启只读或执行权限。在 Orca 设置的 MCP servers 中启用 gpu-roost，并确认 gpu-roost 在 PATH 中。可先让 Agent 列出已授权的环境。':
    'Grant read or execute access in target details. Enable gpu-roost in Orca MCP servers and put gpu-roost on PATH. Ask your agent to list authorized targets.',
  默认环境: 'Default target',
  '在本地工作区打开目标详情，设为默认。CLI 在该目录可用点号代替目标名。默认环境不会自动获得执行权限。':
    'Set the default in target details for a local workspace. Use a dot as the CLI target there. Binding a target grants no access.',
  取消: 'Cancel',
  '读取中…': 'Loading…',
  '没有 Pod': 'No Pods',
  没有后台任务: 'No background jobs',
  日志: 'Logs',
  没有输出: 'No output',
  '查看 Pod': 'View Pods',
  工作负载: 'Workloads',
  模板: 'Templates',
  打开终端: 'Terminal',
  验证连接: 'Check connection',
  后台任务: 'Jobs',
  'Pod 日志': 'Pod logs',
  添加容器: 'Add container',
  'Agent 权限': 'Agent access',
  '允许本机 MCP 客户端以远程账户执行任意命令。只向可信客户端授权。':
    'Allow local MCP clients to run arbitrary commands as the remote user. Grant only to trusted clients.',
  '允许读取 GPU、任务和日志，日志可能包含敏感信息。':
    'Allow GPU, job and log access. Logs may contain sensitive data.',
  '关闭后续访问，已运行的任务会继续。': 'Block future access. Running jobs will continue.',
  '仅限制 MCP 和 gpu-roost agent。具备本机 Shell 权限的程序仍可直接使用 SSH。':
    'Applies only to MCP and gpu-roost agent. Programs with local shell access can still use SSH.',
  取消当前工作区默认环境: 'Clear workspace default',
  设为当前工作区默认环境: 'Set as workspace default',
  已取消绑定: 'Default cleared',
  复制命令: 'Copy command',
  已复制: 'Copied',
  '已选中命令，请按 ⌘C 复制': 'Command selected. Press ⌘C to copy.',
  更多操作: 'More actions',
  断开专用连接: 'Disconnect private session',
  断开: 'Disconnect',
  移除: 'Remove',
  确认移除: 'Confirm removal',
  '名称已存在，请换一个名称': 'Name already in use. Choose another.',
  '正在保存…': 'Saving…',
  手动添加: 'Add manually',
  '填写 SSH 地址和端口': 'Enter SSH address and port',
  '从 ~/.ssh/config 选择主机。添加后再登录。':
    'Choose hosts from ~/.ssh/config. Log in after adding them.',
  导入所选主机: 'Import selected hosts',
  请至少选择一台主机: 'Select at least one host',
  集群: 'Cluster',
  '先添加 Kubernetes 集群，再从命名空间中选择 Pod。':
    'Add a Kubernetes cluster first, then select a Pod.',
  '先添加并登录一台 SSH 主机。': 'Add an SSH host and log in first.',
  'SSH 地址': 'SSH address',
  'user@host 或 SSH 别名': 'user@host or SSH alias',
  '端口（可选）': 'Port (optional)',
  '沿用 SSH 配置': 'Use SSH config',
  让代理进程在关闭终端后继续运行: 'Keep the proxy running after closing the terminal',
  '代理需要交互式密码时请关闭此选项。': 'Turn this off for interactive password prompts.',
  '远程 Kubeconfig 路径': 'Remote kubeconfig path',
  '填写 SSH 主机上的绝对路径。只使用可信的配置文件。':
    'Enter an absolute path on the SSH host. Only use trusted files.',
  读取上下文: 'Fetch contexts',
  配置文件中没有上下文: 'No contexts found',
  上下文: 'Context',
  先读取上下文: 'Fetch contexts first',
  请重新读取上下文: 'Refresh contexts',
  命名空间: 'Namespace',
  '检查 Pod 是否重建': 'Check for a replacement Pod',
  '未找到同名 Pod 和容器，请重新添加。': 'Pod and container not found. Add them again.',
  'Pod 未重建': 'Pod unchanged',
  '确认绑定新 Pod，保存后需重新授权 Agent。':
    'Bind this replacement Pod. Grant agent access again after saving.',
  '获取 Pod 列表': 'List Pods',
  获取运行中的容器: 'List running containers',
  '该命名空间下没有 Pod': 'No Pods in this namespace',
  没有运行中的容器: 'No running containers',
  运行中的容器: 'Running containers',
  选择运行中的容器: 'Choose a running container',
  '可多选。名称自动生成，也可在添加前修改。': 'Select one or more. You can edit the suggested names.',
  名称: 'Name',
  '容器名称或 ID': 'Container name or ID',
  手动填写或从列表选择: 'Enter manually or choose above',
  '供终端和 Agent 使用，例如 lab-01': 'CLI and agent alias, e.g. lab-01',
  '工作目录（可选）': 'Working directory (optional)',
  保存: 'Save',
  '名称以字母或数字开头，可包含 . _ -，最长 63 位':
    'Start with a letter or number. Use letters, numbers, periods, underscores and hyphens. Maximum 63 characters.',
  '请获取并选择 Pod 容器': 'List Pods and select a container',
  '请确认绑定新 Pod': 'Confirm the replacement Pod first',
  确认关闭: 'Confirm revocation',
  确认只读: 'Confirm read access',
  确认允许执行: 'Confirm execution access',
}
const preference = 'gpu-roost-language'
let english = false
export function localeLabel() {
  return english ? '中文' : 'EN'
}

function translate(s) {
  if (Object.hasOwn(en, s)) return en[s]
  for (const [source, target] of [
    ['添加', 'Add '],
    ['编辑', 'Edit '],
  ]) {
    if (s.startsWith(source) && Object.hasOwn(en, s.slice(source.length)))
      return target + en[s.slice(source.length)]
  }
  return s
    .replace(/^详情与设置 /, 'Details and settings for ')
    .replace(/^打开终端 /, 'Open terminal on ')
    .replace(/^命名空间 /, 'Namespace ')
    .replace(/^名称 · /, 'Name · ')
    .replace(/^默认环境 · /, 'Default · ')
    .replace(/ GPU 状态$/, ' GPU status')
    .replace(/ · 暂未添加 Pod$/, ' · No saved Pods')
    .replace(/ · 未连接$/, ' · Disconnected')
    .replace(/^(\d+) 张 GPU/, '$1 GPUs')
    .replace(/ · 数据已过期/, ' · Stale data')
    .replace(/ · 申请记录未知/, ' · Claims unavailable')
    .replace(/^无法读取 GPU · /, 'GPU unavailable · ')
    .replace(/^无法读取连接。/, 'Cannot read connections. ')
    .replace(/^断开 (.+) 的 SSH 连接？$/, 'Disconnect SSH from $1?')
    .replace(
      /^从本机移除 (.+)？远端资源不受影响。$/,
      'Remove $1 locally? Remote resources will be unchanged.',
    )
    .replace(/^GPU (.+) 显存占用$/, 'GPU $1 memory')
    .replace(/^(GPU [^ ]+) · 显存 (.+) · 计算利用率 (.+)$/, '$1 · Memory $2 · Compute $3')
    .replace(/ · 已申请$/, ' · Claimed')
    .replace(/ · (\d+) 个进程$/, ' · $1 processes')
}

// Store original interface strings per node. Never rewrite form values or terminal output.
const originals = new WeakMap()
function localize(root) {
  if (root.nodeType === Node.TEXT_NODE) {
    const parent = root.parentElement
    if (!parent || parent.closest('pre,code,.name,[translate=no]')) return
    const original = originals.get(root) ?? root.data
    const next = english ? translate(original) : original
    if (next !== root.data) {
      originals.set(root, original)
      root.data = next
    }
    return
  }
  if (root.nodeType !== Node.ELEMENT_NODE) return
  if (root.matches('pre,code,[translate=no]')) return
  for (const attr of ['title', 'placeholder', 'aria-label', 'aria-valuetext']) {
    if (!root.hasAttribute(attr)) continue
    const original = originals.get(root)?.[attr] ?? root.getAttribute(attr)
    const next = english ? translate(original) : original
    if (next !== root.getAttribute(attr)) {
      originals.set(root, { ...originals.get(root), [attr]: original })
      root.setAttribute(attr, next)
    }
  }
  root.childNodes.forEach(localize)
}
function paint() {
  document.documentElement.lang = english ? 'en' : 'zh-CN'
  localize(document.body)
}
export function toggleLocale() {
  english = !english
  try {
    sessionStorage.setItem(preference, english ? 'en' : 'zh')
  } catch {}
  paint()
}
export function installLocale() {
  let saved
  try {
    saved = sessionStorage.getItem(preference)
  } catch {}
  english = saved ? saved === 'en' : /^en\b/i.test(window.orca?.locale || '')
  paint()
  new MutationObserver((records) => {
    if (english) for (const record of records) record.addedNodes.forEach(localize)
  }).observe(document.body, { childList: true, subtree: true })
}
