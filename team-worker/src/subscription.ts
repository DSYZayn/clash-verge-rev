interface ProbeEnvironment {
  SUBSCRIPTION_PROBE_URL?: string
  SUBSCRIPTION_PROBE_TOKEN?: string
}

const maxBytes = 10 * 1024 * 1024
const encoder = new TextEncoder()

export async function subscriptionBody(request: Request) {
  if (
    request.headers.get('origin') !== new URL(request.url).origin ||
    request.headers.get('content-type')?.split(';', 1)[0] !== 'application/yaml'
  ) {
    throw new Response('Upload a YAML file from the admin page', { status: 403 })
  }
  if (Number(request.headers.get('content-length')) > maxBytes)
    throw new Response('YAML exceeds 10 MiB', { status: 413 })
  if (!request.body)
    throw new Response('YAML is empty', { status: 400 })

  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const chunks: string[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes)
        throw new Response('YAML exceeds 10 MiB', { status: 413 })
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
  } catch (error) {
    await reader.cancel().catch(() => {})
    if (error instanceof Response) throw error
    throw new Response('Save the YAML as UTF-8 and upload it again', { status: 400 })
  } finally {
    reader.releaseLock()
  }
  const body = chunks.join('')
  if (!body.trim()) throw new Response('YAML is empty', { status: 400 })
  return body
}

async function proof(token: string, subject: string, etag: string, expires: number) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false,
    ['sign', 'verify'],
  )
  const message = encoder.encode(JSON.stringify(['subscription-preview', subject, etag, expires]))
  return { key, message }
}

export async function testSubscription(
  env: ProbeEnvironment, body: string, subject: string, etag: string,
) {
  const { SUBSCRIPTION_PROBE_URL: endpoint, SUBSCRIPTION_PROBE_TOKEN: token } = env
  if (!endpoint?.startsWith('https://') || !token)
    throw new Response('The Mihomo test service is not configured', { status: 503 })

  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(90_000),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/yaml',
      },
      body,
    })
  } catch {
    throw new Response('Could not reach the Mihomo test service', { status: 502 })
  }
  const result = await response.json<Record<string, unknown>>().catch(() => null)
  if (response.status === 422 && typeof result?.error === 'string')
    throw new Response(result.error, { status: 422 })
  if (response.status === 429)
    throw new Response('Another node test is running. Try again shortly.', { status: 429 })
  if (!response.ok || !Array.isArray(result?.nodes) || !Array.isArray(result?.groups))
    throw new Response('Mihomo test service failed', { status: 502 })

  const expires = Date.now() + 30 * 60 * 1000
  const { key, message } = await proof(token, subject, etag, expires)
  const signature = await crypto.subtle.sign('HMAC', key, message)
  const ticket = `${expires}.${btoa(String.fromCharCode(...new Uint8Array(signature)))}`
  return { nodes: result.nodes, groups: result.groups, ticket }
}

export async function hasTestReceipt(
  env: ProbeEnvironment, ticket: string, subject: string, etag: string,
) {
  const match = /^(\d+)\.([A-Za-z0-9+/]{43}=)$/.exec(ticket)
  if (!env.SUBSCRIPTION_PROBE_TOKEN || !match || Number(match[1]) < Date.now())
    return false
  const { key, message } = await proof(env.SUBSCRIPTION_PROBE_TOKEN, subject, etag, Number(match[1]))
  const signature = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0))
  return crypto.subtle.verify('HMAC', key, signature, message)
}
