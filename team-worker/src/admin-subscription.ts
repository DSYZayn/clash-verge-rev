export const SUBSCRIPTION_PANEL = `
<style>
#subscription {margin:24px 0 32px;padding:20px;border:1px solid #e5e7eb;border-radius:12px;background:#fff}
#subscription h2 {margin:0 0 12px;font-size:19px}
#subscription h3 {margin:0 0 10px;font-size:16px}
.subscription-active {margin:0 0 18px;padding:14px;background:#fafbfc;border:1px solid #e5e7eb;border-radius:8px}
.subscription-actions {display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.subscription-actions input {max-width:100%}
.subscription-message {min-height:1.4em;margin:12px 0;font-size:14px;overflow-wrap:anywhere}
.subscription-active details {font-size:14px;overflow-wrap:anywhere}
.subscription-nodes {list-style:none;padding:0;margin:12px 0 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr));gap:8px}
.subscription-nodes li {display:flex;align-items:center;justify-content:space-between;gap:8px;background:#f6f7f9;border-radius:6px;padding:10px 12px;min-width:0}
.subscription-nodes li span:first-child {overflow-wrap:anywhere}
.subscription-nodes small {display:block;color:#6b7280;margin-top:2px}
.subscription-nodes .delay {font-variant-numeric:tabular-nums;white-space:nowrap;color:#166534}
.subscription-nodes .muted {white-space:nowrap}
.subscription-nodes .timeout {color:#b91c1c}
</style>
<section id="subscription" aria-labelledby="subscription-title">
  <h2 id="subscription-title">团队订阅</h2>
  <section class="subscription-active" aria-labelledby="subscription-active-title">
    <h3 id="subscription-active-title">当前上线配置</h3>
    <div id="subscription-active-summary" class="subscription-message">正在读取上线配置…</div>
    <div class="subscription-actions">
      <button id="subscription-active-refresh" type="button">刷新上线状态</button>
      <button id="subscription-active-test" type="button" disabled hidden>测速上线节点</button>
    </div>
    <div id="subscription-active-status" class="subscription-message muted" role="status" hidden></div>
    <details id="subscription-active-details" hidden>
      <summary>查看节点和代理组</summary>
      <p id="subscription-active-groups" class="muted"></p>
      <ul id="subscription-active-nodes" class="subscription-nodes" aria-label="当前上线节点"></ul>
    </details>
  </section>
  <h3>上传新配置</h3>
  <div class="subscription-actions">
    <label for="subscription-file">上传 YAML</label>
    <input id="subscription-file" type="file" accept=".yml,.yaml,application/yaml">
    <button id="subscription-retest" type="button" disabled>重新测速</button>
    <button id="subscription-publish" class="primary" type="button" disabled>发布给团队</button>
  </div>
  <div id="subscription-status" role="status" class="subscription-message muted">选择文件后自动校验并测速。</div>
  <div id="subscription-preview" hidden>
    <label for="subscription-group">代理组</label>
    <select id="subscription-group"></select>
    <ul id="subscription-nodes" class="subscription-nodes" aria-label="节点测速结果"></ul>
  </div>
</section>
<script>
(() => {
  const file = document.getElementById('subscription-file')
  const retest = document.getElementById('subscription-retest')
  const publish = document.getElementById('subscription-publish')
  const status = document.getElementById('subscription-status')
  const preview = document.getElementById('subscription-preview')
  const groups = document.getElementById('subscription-group')
  const nodes = document.getElementById('subscription-nodes')
  const activeSummary = document.getElementById('subscription-active-summary')
  const activeRefresh = document.getElementById('subscription-active-refresh')
  const activeTest = document.getElementById('subscription-active-test')
  const activeStatus = document.getElementById('subscription-active-status')
  const activeDetails = document.getElementById('subscription-active-details')
  const activeGroups = document.getElementById('subscription-active-groups')
  const activeNodes = document.getElementById('subscription-active-nodes')
  const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
  let result
  let testedFile
  let active
  let refreshId = 0

  async function resourceApi(path = '', options) {
    const response = await fetch('/v1/admin/resource' + path, options)
    const data = await response.json().catch(() => null)
    if (!response.ok || !data) throw new Error(data?.error || '请求失败（HTTP ' + response.status + '）')
    return data
  }

  function upload(method, selected, ticket) {
    const headers = { 'content-type': 'application/yaml' }
    if (ticket) {
      headers['x-subscription-test-ticket'] = ticket
      headers['x-subscription-filename'] = encodeURIComponent(selected.name)
    }
    return resourceApi('', { method, headers, body: selected })
  }

  function renderNodeCards(list, visible, emptyText) {
    list.replaceChildren()
    if (!visible.length) {
      const empty = document.createElement('li')
      empty.textContent = emptyText
      list.append(empty)
    }
    for (const node of visible) {
      const row = document.createElement('li')
      const label = document.createElement('span')
      label.textContent = node.name
      const type = document.createElement('small')
      type.textContent = node.type.toUpperCase()
      label.append(type)
      const delay = document.createElement('span')
      delay.className = node.delay === undefined ? 'muted' : node.delay === null ? 'delay timeout' : 'delay'
      delay.textContent = node.delay === undefined ? '未测速' : node.delay === null ? '失败 / 超时' : node.delay + ' ms'
      row.append(label, delay)
      list.append(row)
    }
  }

  function renderNodes() {
    const members = new Set()
    if (groups.value !== '') {
      const byName = new Map(result.groups.map((group) => [group.name, group.members]))
      const pending = [...result.groups[Number(groups.value)].members]
      while (pending.length) {
        const name = pending.pop()
        if (members.has(name)) continue
        members.add(name)
        if (byName.has(name)) pending.push(...byName.get(name))
      }
    }
    const visible = result.nodes.filter((node) => groups.value === '' || members.has(node.name))
    renderNodeCards(nodes, visible, '此组没有可测速的节点')
  }

  function showActiveStatus(message) {
    activeStatus.textContent = message
    activeStatus.hidden = !message
  }

  function showActive(data, check) {
    active = data
    const profile = data?.profile
    activeDetails.hidden = !profile
    activeTest.hidden = !profile?.nodes.length
    activeTest.disabled = !data?.probeConfigured || !!profile?.providerCount
    showActiveStatus('')
    if (!data) {
      activeSummary.textContent = '当前还没有发布配置。'
      return
    }
    const summary = [data.filename || '已发布的订阅']
    summary.push(data.publishedAt ? '发布于 ' + timeFormat.format(new Date(data.publishedAt)) : '未记录发布时间')
    if (profile) {
      summary.push(profile.nodes.length + ' 个内联节点', profile.groups.length + ' 个代理组')
      if (profile.providerCount) summary.push(profile.providerCount + ' 个外部节点源')
      activeGroups.textContent = profile.groups.length ? '代理组 · ' + profile.groups.join('、') : ''
      activeGroups.hidden = !profile.groups.length
      const delays = new Map(check?.nodes.map((node) => [node.name, node.delay]))
      renderNodeCards(activeNodes, profile.nodes.map((node) => ({ ...node, delay: delays.get(node.name) })), '配置中没有内联节点')
      if (profile.providerCount) showActiveStatus('此配置含外部节点源。测速需要内联节点文件。')
      else if (!data.probeConfigured && profile.nodes.length) showActiveStatus('测速服务尚未配置。')
      else if (check) {
        const passed = check.nodes.filter((node) => node.delay !== null).length
        showActiveStatus('测速于 ' + timeFormat.format(new Date(check.testedAt)) + ' · ' + passed + ' / ' + check.nodes.length + ' 个节点响应')
      }
    } else {
      showActiveStatus('无法读取已发布 YAML 的节点详情。')
    }
    activeSummary.textContent = summary.join(' · ')
  }

  async function loadActive() {
    const id = ++refreshId
    activeRefresh.disabled = true
    try {
      const data = await resourceApi()
      if (id === refreshId) showActive(data.active)
    } catch (error) {
      if (id === refreshId) {
        if (active === undefined) activeSummary.textContent = '暂时无法读取上线配置。'
        showActiveStatus('读取上线配置失败 · ' + error.message)
      }
    } finally {
      activeRefresh.disabled = false
    }
  }

  activeRefresh.addEventListener('click', loadActive)
  activeTest.addEventListener('click', async () => {
    const current = active
    activeTest.disabled = true
    showActiveStatus('正在测试上线节点延迟…')
    try {
      const check = await resourceApi('/test-active', { method: 'POST', headers: { 'if-match': current.etag } })
      if (active === current) {
        showActive(current, check)
        activeDetails.open = true
      }
    } catch (error) {
      if (active === current) showActiveStatus('上线节点测速失败 · ' + error.message)
    } finally {
      if (active === current) activeTest.disabled = false
    }
  })

  function busy(active) {
    file.disabled = active
    retest.disabled = active || !file.files[0]
    publish.disabled = active || !testedFile
  }

  async function test() {
    const selected = file.files[0]
    testedFile = undefined
    result = undefined
    preview.hidden = true
    busy(true)
    try {
      if (!selected) {
        status.textContent = '选择文件后自动校验并测速。'
        return
      }
      if (!/\\.ya?ml$/i.test(selected.name)) throw new Error('请选择 .yml 或 .yaml 文件')
      if (!selected.size || selected.size > 10 * 1024 * 1024) throw new Error('请选择 10 MiB 以内的非空文件')
      status.textContent = '正在校验 ' + selected.name + ' 并测试节点延迟…'
      result = await upload('POST', selected)
      const passed = result.nodes.filter((node) => node.delay !== null).length
      groups.replaceChildren(new Option('全部节点', ''))
      result.groups.forEach((group, index) => groups.add(new Option(group.name, index)))
      renderNodes()
      preview.hidden = false
      testedFile = selected
      status.textContent = '校验通过 · ' + passed + ' / ' + result.nodes.length + ' 个节点测速成功'
    } catch (error) {
      status.textContent = '校验或测速失败 · ' + error.message
    } finally {
      busy(false)
    }
  }

  file.addEventListener('change', test)
  retest.addEventListener('click', test)
  groups.addEventListener('change', renderNodes)
  publish.addEventListener('click', async () => {
    if (!testedFile || !result) return
    const anyOnline = result.nodes.some((node) => node.delay !== null)
    const prompt = anyOnline ? '将这份订阅发布给团队？' : '没有节点测速成功。确认发布这份订阅？'
    if (!confirm(prompt)) return
    busy(true)
    try {
      const data = await upload('PUT', testedFile, result.ticket)
      refreshId++
      showActive(data.active)
      status.textContent = '已发布 · ' + testedFile.name
      testedFile = undefined
    } catch (error) {
      status.textContent = '发布失败 · ' + error.message
    } finally {
      busy(false)
    }
  })
  loadActive()
})()
</script>`
