export const SUBSCRIPTION_PANEL = `
<style>
#subscription {margin:24px 0 32px;padding:20px;border:1px solid #e5e7eb;border-radius:12px;background:#fff}
#subscription h2 {margin:0 0 12px;font-size:19px}
.subscription-actions {display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.subscription-actions input {max-width:100%}
#subscription-status {min-height:1.4em;margin:12px 0;font-size:14px}
.subscription-nodes {list-style:none;padding:0;margin:12px 0 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr));gap:8px}
.subscription-nodes li {display:flex;align-items:center;justify-content:space-between;gap:8px;background:#f6f7f9;border-radius:6px;padding:10px 12px;min-width:0}
.subscription-nodes li span:first-child {overflow-wrap:anywhere}
.subscription-nodes small {display:block;color:#6b7280;margin-top:2px}
.subscription-nodes .delay {font-variant-numeric:tabular-nums;white-space:nowrap;color:#166534}
.subscription-nodes .timeout {color:#b91c1c}
</style>
<section id="subscription" aria-labelledby="subscription-title">
  <h2 id="subscription-title">团队订阅</h2>
  <div class="subscription-actions">
    <label for="subscription-file">上传 YAML</label>
    <input id="subscription-file" type="file" accept=".yml,.yaml,application/yaml">
    <button id="subscription-retest" type="button" disabled>重新测速</button>
    <button id="subscription-publish" class="primary" type="button" disabled>发布给团队</button>
  </div>
  <div id="subscription-status" role="status" class="muted">选择文件后自动校验并测速。</div>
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
  let result
  let testedFile

  async function upload(method, selected, ticket) {
    const headers = { 'content-type': 'application/yaml' }
    if (ticket) headers['x-subscription-test-ticket'] = ticket
    const response = await fetch('/v1/admin/resource', { method, headers, body: selected })
    const data = await response.json().catch(() => null)
    if (!response.ok) throw new Error(data?.error || '请求失败（HTTP ' + response.status + '）')
    return data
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
    nodes.replaceChildren()
    if (!visible.length) {
      const empty = document.createElement('li')
      empty.textContent = '此组没有可测速的节点'
      nodes.append(empty)
    }
    for (const node of visible) {
      const row = document.createElement('li')
      const label = document.createElement('span')
      label.textContent = node.name
      const type = document.createElement('small')
      type.textContent = node.type.toUpperCase()
      label.append(type)
      const delay = document.createElement('span')
      delay.className = node.delay === null ? 'delay timeout' : 'delay'
      delay.textContent = node.delay === null ? '失败 / 超时' : node.delay + ' ms'
      row.append(label, delay)
      nodes.append(row)
    }
  }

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
      await upload('PUT', testedFile, result.ticket)
      status.textContent = '已发布 · ' + testedFile.name
      testedFile = undefined
    } catch (error) {
      status.textContent = '发布失败 · ' + error.message
    } finally {
      busy(false)
    }
  })
})()
</script>`
