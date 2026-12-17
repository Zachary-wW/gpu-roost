// All values from SSH, Docker and Kubernetes are rendered as plain text.
export function showForm(api, kind, item = null, parent = '') {
  const { root, rows, aliases, request } = api
  const initial = item || {}
  const form = document.createElement('form')
  form.className = 'stack'
  form.autocomplete = 'off'
  root.replaceChildren(form)

  function el(tag, container, text = '', className = '') {
    const node = document.createElement(tag)
    node.textContent = text
    node.className = className
    container.append(node)
    return node
  }
  const note = (text) => el('p', form, text, 'muted')
  function button(text, action, container = form) {
    const control = el('button', container, text)
    control.type = 'button'
    control.onclick = action
    return control
  }
  function field(label, key, placeholder, required = true, options = null) {
    const wrapper = el('label', form, label)
    const input = el(options ? 'select' : 'input', wrapper)
    if (options) {
      for (const [value, text] of options) {
        const opt = new Option(text, value)
        if (value) opt.translate = false
        input.add(opt)
      }
    } else {
      input.placeholder = placeholder
      input.spellcheck = false
    }
    input.name = key
    input.required = required
    if (initial[key] != null) input.value = initial[key]
    return input
  }
  function check(container, label, checked = false) {
    const wrapper = el('label', container, '', 'choice')
    const input = el('input', wrapper)
    input.type = 'checkbox'
    input.checked = checked
    wrapper.append(document.createTextNode(label))
    return input
  }
  const error = el('div', form, '', 'error')
  error.setAttribute('role', 'alert')
  error.hidden = true
  async function run(trigger, label, fn) {
    if (form.inert) return
    const original = trigger.textContent
    form.inert = true
    trigger.textContent = label
    error.hidden = true
    try {
      await fn()
    } catch (e) {
      error.hidden = false
      error.textContent = e.message || String(e)
      error.scrollIntoView({ block: 'nearest' })
    } finally {
      trigger.textContent = original
      form.inert = false
      if (form.isConnected) trigger.focus({ preventScroll: true })
    }
  }
  const used = new Set(rows.map((r) => r.name))
  function suggest(raw) {
    const base = raw.replace(/^[^a-z0-9]+/i, '').slice(0, 58) || kind
    let candidate = base
    for (let i = 2; used.has(candidate); i++) candidate = base + '-' + i
    return candidate
  }
  const save = (entry) => {
    if (entry.name !== item?.name && used.has(entry.name)) throw Error('名称已存在，请换一个名称')
    return request('roost.save', { old: item?.name || '', item: entry })
  }
  function submit(label, action) {
    const trigger = el('button', form, label, 'primary')
    trigger.type = 'submit'
    form.onsubmit = (event) => {
      event.preventDefault()
      void run(trigger, '正在保存…', action)
    }
  }

  const available = aliases.filter((alias) => !rows.some((r) => !r.parent && r.target === alias))
  if (kind === 'host' && !item && available.length) {
    const modes = el('div', form, '', 'row')
    const manual = button('手动添加', () => showForm({ ...api, aliases: [] }, kind), modes)
    manual.title = '填写 SSH 地址和端口'
    note('从 ~/.ssh/config 选择主机。添加后再登录。')
    const list = el('div', form, '', 'stack')
    const entries = available.map((alias) => {
      const box = check(list, alias)
      box.parentElement.translate = false
      return [alias, box]
    })
    submit('导入所选主机', async () => {
      const selected = entries.filter(([, box]) => box.checked)
      if (!selected.length) throw Error('请至少选择一台主机')
      let first
      for (const [target, box] of selected) {
        const name = suggest(target)
        try {
          await save({ kind, name, target })
        } catch (e) {
          throw Error(target + ' 保存失败。' + e.message)
        }
        first ||= name
        used.add(name)
        box.checked = false
        box.disabled = true
      }
      if (form.isConnected) await api.saved(first)
    })
    return
  }

  let host,
    target,
    port,
    detach,
    config,
    context,
    namespace,
    container,
    replacement,
    consent,
    selected = []
  const parentKind = kind === 'pod' ? 'cluster' : 'host'
  if (kind !== 'host') {
    const sources = rows.filter((r) => (parentKind === 'cluster' ? r.kind === 'cluster' : !r.parent))
    const label = parentKind === 'cluster' ? '集群' : 'SSH 主机'
    if (!sources.length) {
      note(
        parentKind === 'cluster'
          ? '先添加 Kubernetes 集群，再从命名空间中选择 Pod。'
          : '先添加并登录一台 SSH 主机。',
      )
    } else {
      host = field(
        label,
        'parent',
        '',
        true,
        sources.map((r) => [
          r.name,
          r.name + (r.namespace ? ' · ' + r.namespace : '') + (r.active ? '' : ' · 未连接'),
        ]),
      )
      if (!item && sources.some((r) => r.name === parent)) host.value = parent
      if (item) host.disabled = true
    }
    if (!item) button('添加' + label, () => api.add(parentKind, ''))
    if (!host) return
  }

  if (kind === 'host') {
    target = field('SSH 地址', 'target', 'user@host 或 SSH 别名')
    port = field('端口（可选）', 'port', '沿用 SSH 配置', false)
    port.inputMode = 'numeric'
    detach = check(form, '让代理进程在关闭终端后继续运行', !!initial.detachProxy)
    const hint = note('代理需要交互式密码时请关闭此选项。')
    const showProxy = (visible) => {
      detach.parentElement.hidden = !visible
      hint.hidden = !visible
    }
    showProxy(initial.method === 'ProxyCommand')
    let revision = 0
    const detect = async () => {
      const current = ++revision
      const host = target.value.trim()
      if (!host) return
      try {
        const result = await request('roost.sshMethod', { target: host, port: port.value.trim() })
        if (current === revision) showProxy(result.method === 'ProxyCommand')
      } catch {
        if (current === revision) showProxy(false)
      }
    }
    for (const input of [target, port]) {
      input.oninput = () => {
        revision++
        showProxy(false)
      }
      input.onchange = detect
    }
  } else if (kind === 'cluster') {
    config = field('远程 Kubeconfig 路径', 'kubeconfig', '/root/.kube/config')
    note('填写 SSH 主机上的绝对路径。只使用可信的配置文件。')
    const fetch = button('读取上下文', () => {
      if (!config.reportValidity()) return
      void run(fetch, '读取中…', async () => {
        const result = await request('roost.action', {
          name: host.value,
          op: 'contexts',
          id: config.value.trim(),
        })
        const options = result.output.split(/\r?\n/).filter(Boolean)
        if (!options.length) throw Error('配置文件中没有上下文')
        const previous = context.value
        context.replaceChildren(
          ...options.map((v) => {
            const option = new Option(v, v)
            option.translate = false
            return option
          }),
        )
        if (options.includes(previous)) context.value = previous
      })
    })
    context = field('上下文', 'context', '', true, [
      [initial.context || '', initial.context || '先读取上下文'],
    ])
    config.oninput = host.onchange = () => context.replaceChildren(new Option('请重新读取上下文', ''))
    namespace = field('命名空间', 'namespace', 'default')
    if (!item) namespace.value = 'default'
  } else if (kind === 'pod' && item) {
    note(item.pod + ' / ' + item.container)
    const status = note('UID · ' + item.uid)
    const fetch = button('检查 Pod 是否重建', () =>
      run(fetch, '读取中…', async () => {
        replacement = null
        consent.checked = false
        consent.parentElement.hidden = true
        status.textContent = 'UID · ' + item.uid
        const { pods } = await request('roost.action', { name: item.parent, op: 'pods' })
        const current = pods.find((r) => r.pod === item.pod && r.container === item.container)
        if (!current) throw Error('未找到同名 Pod 和容器，请重新添加。')
        if (current.uid === item.uid) {
          status.textContent = 'Pod 未重建'
          return
        }
        replacement = current
        status.textContent = 'UID · ' + item.uid + ' → ' + current.uid
        consent.parentElement.hidden = false
      }),
    )
    consent = check(form, '确认绑定新 Pod，保存后需重新授权 Agent。')
    consent.parentElement.hidden = true
  } else {
    const pod = kind === 'pod'
    const fetch = button(pod ? '获取 Pod 列表' : '获取运行中的容器', () =>
      run(fetch, '读取中…', async () => {
        resetList()
        const result = await request('roost.action', {
          name: host.value,
          op: pod ? 'pods' : 'containers',
        })
        const entries = pod ? result.pods : result.containers.map((container) => ({ container }))
        if (!entries.length) throw Error(pod ? '该命名空间下没有 Pod' : '没有运行中的容器')
        if (item) {
          const chooser = el('select', choices)
          chooser.setAttribute('aria-label', '运行中的容器')
          chooser.add(new Option('选择运行中的容器', ''))
          for (const entry of entries) chooser.add(new Option(entry.container, entry.container))
          chooser.onchange = () => {
            container.value = chooser.value
          }
          return
        }
        el('small', choices, '可多选。名称自动生成，也可在添加前修改。')
        const taken = new Set(used)
        for (const entry of entries) {
          const label = pod
            ? entry.pod + ' / ' + entry.container + ' · ' + entry.phase
            : entry.container
          const box = check(choices, label)
          box.parentElement.translate = false
          const wrapper = el('label', choices, '名称')
          const alias = el('input', wrapper)
          const base = suggest(pod ? entry.pod : entry.container)
          alias.value = base
          for (let i = 2; taken.has(alias.value); i++) alias.value = base.slice(0, 58) + '-' + i
          taken.add(alias.value)
          alias.maxLength = 63
          alias.setAttribute('aria-label', '名称 · ' + label)
          wrapper.hidden = true
          box.onchange = () => {
            wrapper.hidden = !box.checked
            alias.required = box.checked
            if (box.checked) selected.push({ box, alias, entry })
            else selected = selected.filter((row) => row.box !== box)
            name.disabled = selected.length > 0
            name.parentElement.hidden = name.disabled || pod
            if (container) {
              container.disabled = name.disabled
              container.parentElement.hidden = name.disabled
            }
          }
        }
      }),
    )
    const choices = el('div', form, '', 'stack')
    if (!pod) {
      container = field('容器名称或 ID', 'container', '手动填写或从列表选择')
      container.oninput = () => {
        if (!customName) name.value = suggest(container.value)
      }
    }
    function resetList() {
      choices.replaceChildren()
      selected = []
      name.disabled = pod
      name.parentElement.hidden = pod
      if (container) {
        container.disabled = false
        container.parentElement.hidden = false
      }
    }
    host.onchange = () => {
      resetList()
      if (container) container.value = ''
      if (!customName) name.value = ''
    }
  }

  const name = field('名称', 'name', '供终端和 Agent 使用，例如 lab-01')
  name.maxLength = 63
  if (kind === 'pod' && !item) {
    name.disabled = true
    name.parentElement.hidden = true
  }
  let customName = !!item
  name.oninput = () => {
    customName = !!name.value
  }
  if (target)
    target.oninput = () => {
      if (!customName) name.value = suggest(target.value.trim().split('@').pop())
    }
  const cwd = kind !== 'cluster' && field('工作目录（可选）', 'cwd', '/workspace', false)
  submit(item ? '保存' : '添加', async () => {
    if (selected.length) {
      const names = selected.map((row) => row.alias.value.trim())
      if (new Set(names).size !== names.length || names.some((n) => used.has(n)))
        throw Error('名称已存在，请换一个名称')
      if (names.some((n) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(n)))
        throw Error('名称以字母或数字开头，可包含 . _ -，最长 63 位')
      for (const { box, alias, entry } of [...selected]) {
        const { pod, uid, container } = entry
        const name = alias.value.trim()
        await save({
          kind,
          parent: host.value,
          name,
          cwd: cwd.value.trim(),
          container,
          ...(pod ? { pod, uid } : {}),
        })
        used.add(name)
        box.checked = false
        box.disabled = true
        box.onchange()
      }
      if (form.isConnected) await api.saved(names[0])
      return
    }
    if (kind === 'pod' && !item) throw Error('请获取并选择 Pod 容器')
    const entry = { kind, name: name.value.trim() }
    if (host) entry.parent = host.value
    if (cwd) entry.cwd = cwd.value.trim()
    if (target)
      Object.assign(entry, {
        target: target.value.trim(),
        port: port.value.trim(),
        detachProxy: detach.checked && (!detach.parentElement.hidden ||
          (initial.target === target.value.trim() && (initial.port || '') === port.value.trim())),
      })
    if (config)
      Object.assign(entry, {
        kubeconfig: config.value.trim(),
        context: context.value,
        namespace: namespace.value.trim(),
      })
    if (kind === 'docker') entry.container = container.value.trim()
    if (kind === 'pod') {
      if (replacement && !consent.checked) throw Error('请确认绑定新 Pod')
      const { pod, uid, container } = replacement || item
      Object.assign(entry, { pod, uid, container })
    }
    await save(entry)
    if (form.isConnected) await api.saved(entry.name)
  })
}
