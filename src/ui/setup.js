export async function showSetup(root, request) {
  const zh = (document.documentElement.lang || orca.locale).startsWith('zh')
  const t = (cn, en) => (zh ? cn : en)
  function element(tag, text, cls = '') {
    const node = document.createElement(tag)
    node.textContent = text
    node.className = cls
    return node
  }
  const content = element('div', '', 'stack')
  const feedback = element('p', t('检查中…', 'Checking…'))
  feedback.setAttribute('role', 'status')
  root.replaceChildren(feedback, content)
  async function run(fn) {
    content.inert = true
    feedback.textContent = t('检查中…', 'Checking…')
    try {
      feedback.textContent = await fn()
    } catch (e) {
      feedback.textContent = e.message
    } finally {
      content.inert = false
      if (feedback.textContent) feedback.scrollIntoView({ block: 'nearest' })
    }
  }
  function button(label, fn) {
    const b = element('button', label)
    b.type = 'button'
    b.onclick = () => run(fn)
    return b
  }
  function render({ files, granted, onPath, canLink }) {
    const labels = {
      installed: t('已安装', 'Installed'),
      conflict: t('已有文件，未覆盖', 'Existing file preserved'),
      broken: t('入口不可用', 'Broken launcher'),
    }
    const sections = [
      ['cli', 'oremote CLI', '~/.local/bin/oremote'],
      [
        'codex',
        t('Codex 技能（可选）', 'Codex skill (optional)'),
        '~/.agents/skills/gpu-roost/SKILL.md',
      ],
      [
        'claude',
        t('Claude Code 技能（可选）', 'Claude Code skill (optional)'),
        '~/.claude/skills/gpu-roost/SKILL.md',
      ],
    ]
    content.replaceChildren(
      element(
        'p',
        t(
          '安装命令入口后，可通过 MCP 访问已授权的环境。技能提供使用说明，不会更改权限。',
          'Install the CLI to use MCP with authorized targets. Skills add instructions only.',
        ),
      ),
    )
    for (const [key, title, path] of sections) {
      const box = element('section', '', 'group stack')
      box.append(element('h3', title), element('code', path))
      if (files[key] !== 'missing') box.append(element('small', labels[files[key]]))
      else if (key === 'cli' && !canLink)
        box.append(
          element(
            'p',
            t(
              '请先安装正式插件和 Node.js 22.13 或更高版本。',
              'Install the Orca plugin and Node.js 22.13+ first.',
            ),
          ),
        )
      else
        box.append(
          button(t('安装 ', 'Install ') + title, async () => {
            render(await request('setup.install', { key }))
            return t(
              '请查看安装状态。新会话会加载技能。',
              'Review the status above. Start a new session to load skills.',
            )
          }),
        )
      if (key === 'cli' && files.cli === 'installed') {
        box.append(
          element(
            'small',
            onPath
              ? t('Orca 可找到命令', 'Available on Orca worker PATH')
              : t(
                  '请把 ~/.local/bin 放在 Orca 的 PATH 前面。',
                  'Put ~/.local/bin first on Orca’s PATH.',
                ),
          ),
        )
        box.append(
          button(t('测试本机 MCP', 'Test local MCP'), async () => {
            const { count } = await request('setup.probe')
            return t(
              '本机 MCP 返回 ' + count + ' 个工具。请在 Agent 中调用 discover 验证连接。',
              'Local MCP returned ' +
                count +
                ' tools. Call discover in your agent to verify its connection.',
            )
          }),
        )
      }
      content.append(box)
    }
    content.append(
      element('h3', t('连接 Agent', 'Connect an agent')),
      element(
        'p',
        t(
          '在 Orca 设置的 MCP servers → From plugins 中为 Agent 开启 remote-fleet。进入环境详情，先授予只读权限。',
          'Enable remote-fleet for the agent under Settings → MCP servers → From plugins. Grant read access in the target details.',
        ),
      ),
      element(
        'p',
        granted === null
          ? t('无法读取权限', 'Cannot read permissions')
          : t('已授权环境 ' + granted, 'Authorized targets ' + granted),
      ),
      element(
        'code',
        t(
          '请用 remote-fleet 的 discover 列出我能访问的环境。',
          'Use remote-fleet discover to list my authorized environments.',
        ),
      ),
    )
  }
  await run(async () => {
    render(await request('setup.status'))
    return ''
  })
}
