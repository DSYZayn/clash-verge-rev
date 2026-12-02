import { spawn, execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { dump, JSON_SCHEMA, load } from 'js-yaml'

const execute = promisify(execFile)
const maxBytes = 10 * 1024 * 1024
const maxNodes = 120
const testUrl = 'https://www.gstatic.com/generate_204'
const mihomo = process.env.MIHOMO_BIN ?? 'mihomo'
const token = process.env.SUBSCRIPTION_PROBE_TOKEN
const approvedHosts = new Set(
  (process.env.PROBE_NODE_HOSTS ?? '').toLowerCase().split(',').map((host) => host.trim()).filter(Boolean),
)
if (!token || !approvedHosts.size) throw new Error('Configure SUBSCRIPTION_PROBE_TOKEN and PROBE_NODE_HOSTS')

class InvalidProfile extends Error {}

function parseProfile(body) {
  let profile
  try {
    profile = load(body, { schema: JSON_SCHEMA })
  } catch (error) {
    const line = error.mark ? ` at line ${error.mark.line + 1}` : ''
    throw new InvalidProfile(`Invalid YAML${line}`)
  }
  if (!profile || !Array.isArray(profile.proxies) || !profile.proxies.length)
    throw new InvalidProfile('The file must contain a nonempty proxies list')
  if (profile.proxies.length > maxNodes)
    throw new InvalidProfile(`A file can contain at most ${maxNodes} nodes`)
  if (Object.keys(profile['proxy-providers'] ?? {}).length)
    throw new InvalidProfile('Export the proxy providers as inline nodes before uploading')

  const forbidden = new Set([
    'dialer-proxy', 'interface-name', 'routing-mark', 'ca', 'certificate', 'private-key',
    'certificate-path', 'private-key-path', 'ca-str', 'ca-path', 'exec', 'command',
  ])
  const fields = new Set()
  function inspect(value, depth = 0) {
    if (typeof value === 'string' && value.length > 8192)
      throw new InvalidProfile('A node setting is too long')
    if (value === null || typeof value !== 'object') return
    if (depth > 12 || fields.has(value))
      throw new InvalidProfile('Cyclic or shared YAML objects are not supported in nodes')
    fields.add(value)
    for (const [key, setting] of Object.entries(value)) {
      if (forbidden.has(key.toLowerCase()))
        throw new InvalidProfile(`A node contains an unsupported setting: ${key}`)
      inspect(setting, depth + 1)
    }
  }

  const names = new Set()
  const localTypes = new Set(['direct', 'reject', 'dns', 'relay', 'pass', 'compatible', 'ssh'])
  for (const [index, node] of profile.proxies.entries()) {
    const number = index + 1
    if (!node || typeof node.name !== 'string' || !node.name.trim() ||
        node.name.length > 160 || names.has(node.name))
      throw new InvalidProfile(`Node ${number} needs a unique name of at most 160 characters`)
    if (typeof node.type !== 'string' || localTypes.has(node.type.toLowerCase()) ||
        typeof node.server !== 'string' || !approvedHosts.has(node.server.toLowerCase()) ||
        !Number.isInteger(node.port) || node.port < 1 || node.port > 65535)
      throw new InvalidProfile(`Node ${number} needs a supported proxy type, an approved host and a valid port`)
    inspect(node)
    names.add(node.name)
  }

  const configGroups = profile['proxy-groups'] ?? []
  if (!Array.isArray(configGroups) || configGroups.length > maxNodes)
    throw new InvalidProfile(`Proxy groups must be a list of at most ${maxNodes} entries`)
  const groups = configGroups.map((group) => {
    if (!group || typeof group.name !== 'string' || !group.name.trim() ||
        group.name.length > 160 || names.has(group.name) ||
        (group.proxies !== undefined && (!Array.isArray(group.proxies) || group.proxies.length > 500)) ||
        group.use?.length)
      throw new InvalidProfile('Proxy groups need unique names and must refer to inline nodes')
    names.add(group.name)
    return {
      name: group.name,
      members: group.proxies ?? (group['include-all'] || group['include-all-proxies']
        ? profile.proxies.map((node) => node.name) : []),
    }
  })
  const builtin = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'])
  for (const group of groups) {
    if (group.members.some((name) => !names.has(name) && !builtin.has(name)))
      throw new InvalidProfile('A proxy group refers to a missing node or group')
  }
  return { nodes: profile.proxies, groups, configGroups }
}

function coreGet(socketPath, secret, path, timeout) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, signal: AbortSignal.timeout(timeout), headers: {
      authorization: `Bearer ${secret}`,
    } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('error', reject)
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Mihomo request failed'))
        try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function checkProfile({ nodes, groups, configGroups }) {
  const dir = await mkdtemp(join(tmpdir(), 'mihomo-'))
  const path = join(dir, 'config.yaml')
  const socket = join(dir, 'controller.sock')
  const secret = randomBytes(32).toString('hex')
  const args = ['-d', dir, '-f', path]
  let child
  let stopped
  try {
    const config = {
      'external-controller-unix': socket,
      'secret': secret,
      'log-level': 'silent',
      'proxies': nodes,
      'rules': ['MATCH,REJECT'],
    }
    // Parse the uploaded group definitions with the core, but leave them out of
    // the live probe config so health checks cannot dial profile-supplied URLs.
    await writeFile(path, dump({ ...config, 'proxy-groups': configGroups }, { noRefs: true }), { mode: 0o600 })
    try {
      await execute(mihomo, [...args, '-t'], { timeout: 8_000 })
    } catch (error) {
      if (error.code === 'ENOENT' || error.killed) throw error
      throw new InvalidProfile('Mihomo rejected the proxy or group configuration')
    }
    await writeFile(path, dump(config, { noRefs: true }))
    child = spawn(mihomo, args, { stdio: 'ignore' })
    stopped = new Promise((resolve) => {
      child.once('error', resolve)
      child.once('close', resolve)
    })
    for (let attempt = 0; ; attempt++) {
      try {
        await coreGet(socket, secret, '/version', 300)
        break
      } catch (error) {
        if (attempt === 19 || child.exitCode !== null) throw error
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }

    const results = []
    for (let start = 0; start < nodes.length; start += 12) {
      results.push(...await Promise.all(nodes.slice(start, start + 12).map(async (node) => {
        const query = new URLSearchParams({ url: testUrl, timeout: '4500', expected: '204' })
        const result = await coreGet(socket, secret, `/proxies/${encodeURIComponent(node.name)}/delay?${query}`, 5000).catch(() => null)
        const delay = Number.isFinite(result?.delay) && result.delay > 0 ? result.delay : null
        return { name: node.name, type: node.type, delay }
      })))
    }
    return { nodes: results, groups }
  } finally {
    child?.kill('SIGKILL')
    await stopped
    await rm(dir, { recursive: true, force: true })
  }
}

let busy = false
createServer(async (req, res) => {
  const reply = (status, result) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(result))
  }
  if (req.method !== 'POST' || req.url !== '/test') return reply(404, { error: 'Not found' })
  const received = Buffer.from(req.headers.authorization ?? '')
  const expected = Buffer.from(`Bearer ${token}`)
  if (received.length !== expected.length || !timingSafeEqual(received, expected))
    return reply(401, { error: 'Unauthorized' })
  if (busy) return reply(429, { error: 'Another test is running' })
  if (Number(req.headers['content-length']) > maxBytes) return reply(413, { error: 'File is too large' })
  busy = true
  try {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > maxBytes) {
        reply(413, { error: 'File is too large' })
        return
      }
      chunks.push(chunk)
    }
    reply(200, await checkProfile(parseProfile(Buffer.concat(chunks).toString('utf8'))))
  } catch (error) {
    if (error instanceof InvalidProfile) reply(422, { error: error.message })
    else reply(500, { error: 'Mihomo is unavailable' })
  } finally {
    busy = false
  }
}).listen(Number(process.env.PORT ?? 8080), '0.0.0.0')
