import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { directEndpointUrl, jsonRpcResponseSchema, pairingQrSchema } from '@cherrystudio/remote-protocol'
import { connectSecureChannel, createDeviceIdentity, RemoteSocketStream } from '@cherrystudio/remote-transport'
import { peerIdFromString } from '@libp2p/peer-id'

const versions = [1]
const defaultTitle = 'PackChat'
const stateDir = process.env.CHERRY_BRIDGE_STATE_DIR ??
  (process.env.USERPROFILE && join(process.env.USERPROFILE, 'AppData', 'Local', 'CherryPackChatBridge'))
const stateFile = stateDir && join(stateDir, 'device.json')
const terminal = new Set(['completed', 'cancelled', 'failed', 'interrupted'])
const silent = Object.assign(() => {}, { error() {}, trace() {}, enabled: false, newScope: () => silent })
const logger = { forComponent: () => silent }

class Rpc {
  pending = new Map()
  notifications = new Set()
  closed = false

  constructor(channel) {
    this.channel = channel
    void this.read()
  }

  async read() {
    try {
      while (!this.closed) {
        const frame = await this.channel.read()
        if (frame == null) break
        if (frame.method && frame.id === undefined) {
          for (const callback of this.notifications) callback(frame.method, frame.params)
          continue
        }
        const result = jsonRpcResponseSchema.safeParse(frame)
        if (!result.success) continue
        const entry = this.pending.get(result.data.id)
        if (!entry) continue
        if ('error' in result.data) {
          const reason = result.data.error.data?.reason ?? result.data.error.code
          entry.reject(new Error(entry.method + ' rejected (' + reason + ')'))
        } else {
          entry.resolve(result.data.result)
        }
      }
    } catch {
      // The peer can close the transport at any time.
    } finally {
      this.closed = true
      for (const entry of this.pending.values()) entry.reject(new Error('Cherry Studio connection closed'))
    }
  }

  async request(method, params, timeoutMs = 8000) {
    if (this.closed) throw new Error('Cherry Studio connection closed')
    const id = randomUUID()
    let timer
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, method })
        timer = setTimeout(() => reject(new Error(method + ' timed out')), timeoutMs)
        void this.channel.write({ jsonrpc: '2.0', id, method, params }).catch(reject)
      })
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }
}

async function dial(endpoint, identity, remoteIdentity) {
  // Decode the pinned peer identity before opening a socket.
  peerIdFromString(remoteIdentity)
  const socket = new WebSocket(directEndpointUrl(endpoint), { handshakeTimeout: 5000 })
  socket.on('error', () => {})
  socket.binaryType = 'arraybuffer'
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(6000) })
    const stream = new RemoteSocketStream(socket, silent, 'outbound')
    const channel = await connectSecureChannel(stream, {
      identity, remoteIdentity, protocolVersions: versions, logger, signal: AbortSignal.timeout(8000)
    })
    const rpc = new Rpc(channel)
    const hello = await rpc.request('connection.hello', { protocolVersions: versions })
    return { rpc, hello, close: () => socket.terminate() }
  } catch (error) {
    socket.terminate()
    throw error
  }
}

async function readStdin(limit) {
  if (process.stdin.isTTY) throw new Error('Pipe the input into this command')
  let result = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    result += chunk
    if (Buffer.byteLength(result) > limit) throw new Error('Input exceeds the byte limit')
  }
  return result.trim()
}

async function pair() {
  try {
    await readFile(stateFile)
    throw new Error('This client already has a saved pairing')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  let invitation
  try {
    invitation = pairingQrSchema.parse(JSON.parse(await readStdin(10 * 1024)))
  } catch {
    throw new Error('Expected the raw Cherry Studio pairing JSON on stdin')
  }
  if (!invitation.protocolVersions.includes(1)) throw new Error('Peer does not offer protocol version 1')
  const endpoints = invitation.v === 3 ? invitation.endpoints :
    invitation.ips.map(host => ({ host, port: invitation.port, security: 'ws' }))
  const identity = await createDeviceIdentity()
  let link
  let endpoint
  for (const candidate of endpoints.slice(0, 4)) {
    try {
      link = await dial(candidate, identity, invitation.desktopIdentity)
      endpoint = candidate
      break
    } catch {
      // Candidates are tried before submitting a claim. A submitted claim is never retried.
    }
  }
  if (!link) throw new Error('Could not establish a secure connection to the advertised desktop')
  try {
    const claim = await link.rpc.request('pairing.claim', {
      invitationId: invitation.invitationId, invitationSecret: invitation.invitationSecret,
      deviceName: 'PackChat Bridge', platform: 'desktop', capabilities: ['agent']
    })
    if (typeof claim.claimId !== 'string' || !/^\d{6}$/.test(claim.verificationCode)) {
      throw new Error('Cherry Studio returned an invalid pairing claim')
    }
    console.error('Compare this code in Cherry Studio, then approve Agent access: ' + claim.verificationCode)
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      const result = await link.rpc.request('pairing.get', { claimId: claim.claimId })
      if (result.status === 'approved' && typeof result.deviceId === 'string') {
        if (!result.authorization?.grants?.some(grant => grant.domain === 'agent')) {
          throw new Error('Pairing was approved without Agent access')
        }
        await mkdir(stateDir, { recursive: true })
        await writeFile(stateFile, JSON.stringify({
          deviceId: result.deviceId, endpoint, desktopIdentity: invitation.desktopIdentity,
          identity: Buffer.from(identity).toString('base64')
        }), { flag: 'wx', mode: 0o600 })
        return { status: 'paired' }
      }
      if (result.status !== 'pending') throw new Error('Pairing ended with status ' + result.status)
      await delay(1000)
    }
    throw new Error('Pairing approval timed out')
  } finally {
    link.close()
  }
}

async function withDevice(work) {
  const device = JSON.parse(await readFile(stateFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('The bridge is not paired')
    throw error
  }))
  const link = await dial(device.endpoint, Buffer.from(device.identity, 'base64'), device.desktopIdentity)
  let heartbeat
  try {
    await link.rpc.request('connection.authenticate', { deviceId: device.deviceId })
    heartbeat = setInterval(() => {
      void link.rpc.request('connection.ping', { nonce: randomUUID() }).catch(() => link.close())
    }, Math.max(1000, (link.hello.heartbeatMs ?? 15_000) / 2))
    return await work(link.rpc)
  } finally {
    clearInterval(heartbeat)
    link.close()
  }
}

async function* pages(rpc, method, params) {
  let cursor
  const seen = new Set()
  do {
    const page = await rpc.request(method, cursor ? { ...params, cursor } : params)
    yield* page.items
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw new Error(method + ' returned a repeated cursor')
    seen.add(cursor)
  } while (cursor)
}

async function findSession(rpc, requestedId) {
  if (requestedId) return (await rpc.request('agent.sessions.get', { sessionId: requestedId })).session
  const matches = []
  for await (const session of pages(rpc, 'agent.sessions.list', { limit: 30 })) {
    if (session.title === defaultTitle) matches.push(session)
  }
  if (matches.length !== 1) throw new Error('Default title did not resolve uniquely. Supply a session ID.')
  return matches[0]
}

async function readTextPart(rpc, sessionId, part) {
  if (part.state !== 'completed') throw new Error('Assistant text is still streaming')
  if (typeof part.content?.text === 'string') return part.content.text
  const ref = part.content?.ref
  const size = Number(ref?.byteLength)
  if (!ref || !Number.isSafeInteger(size) || size < 0 || size > 65536) {
    throw new Error('Invalid or oversized text reference')
  }
  const chunks = []
  let offset = 0
  while (offset < size) {
    const maxBytes = Math.min(24576, size - offset)
    const page = await rpc.request('agent.content.read', {
      sessionId, contentId: ref.contentId, revision: ref.revision,
      offset: String(offset), maxBytes
    })
    const bytes = Buffer.from(page.dataBase64, 'base64')
    const next = offset + bytes.length
    if (page.contentId !== ref.contentId || page.revision !== ref.revision ||
        page.offset !== String(offset) || page.nextOffset !== String(next) ||
        !bytes.length || bytes.length > maxBytes || page.eof !== (next === size)) {
      throw new Error('Cherry returned inconsistent text content')
    }
    chunks.push(bytes)
    offset = next
  }
  const bytes = Buffer.concat(chunks)
  if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
    throw new Error('Cherry text content failed its integrity check')
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

async function replyText(rpc, sessionId, messageId) {
  const session = await findSession(rpc, sessionId)
  for await (const message of pages(rpc, 'agent.messages.list', {
    sessionId, historyRevision: session.historyRevision, partsMode: 'paged', limit: 30
  })) {
    if (message.messageId !== messageId || message.role !== 'assistant') continue
    if (message.status !== 'success') throw new Error('Assistant reply is not complete')
    const text = []
    for await (const part of pages(rpc, 'agent.parts.list', {
      sessionId, messageId, messageRevision: message.revision, limit: 30
    })) {
      if (part.kind !== 'text') continue
      text.push(await readTextPart(rpc, sessionId, part))
    }
    return { text: text.join('\n') }
  }
  throw new Error('The completed assistant message was not found')
}

export async function send(rpc, requestedId, text, { timeoutMs = 90_000, waitForInteractions = false, onApproval = () => {} } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) throw new Error('Invalid reply wait limit')
  if (!text) throw new Error('Message is empty')
  const { sessionId } = await findSession(rpc, requestedId)
  const commandId = randomUUID()
  let subscriptionId
  let submitted = false
  let reset = false
  let latestCursor
  const settled = new Map()
  let waitingForApproval = false
  const interactions = new Map()
  let nextInteractionCheck = 0
  async function checkInteractions() {
    // Some prompts are reported as interactions while execution stays running.
    const pending = new Map()
    for await (const item of pages(rpc, 'agent.interactions.list', { sessionId, limit: 30 })) {
      if (item.status === 'pending') pending.set(item.interactionId, item)
    }
    return pending
  }
  const onNotification = (method, params) => {
    if (params?.subscriptionId !== subscriptionId) return
    if (method === 'agent.subscriptions.resetRequired') reset = true
    if (method !== 'agent.events' || !Array.isArray(params.events)) return
    for (const event of params.events) {
      latestCursor = { sessionId, streamEpoch: params.streamEpoch, seq: event.seq }
      if (event.kind === 'interaction.updated' && event.payload?.interactionId) {
        interactions.set(event.payload.interactionId, event.payload)
      }
      if (event.kind !== 'execution.updated') continue
      const execution = event.payload
      if (execution?.executionId) {
        settled.set(execution.executionId, execution)
      }
    }
  }
  rpc.notifications.add(onNotification)
  try {
    const subscription = await rpc.request('agent.sessions.subscribe', { sessionId })
    subscriptionId = subscription.subscriptionId
    // This client tracks new executions only. It does not materialize the historical projection.
    const appliedCursor = subscription.checkpoint?.cursor ?? subscription.fromCursor
    if (!appliedCursor) throw new Error('Cherry Studio did not provide a subscription cursor')
    await rpc.request('agent.subscriptions.activate', { subscriptionId, appliedCursor })

    const session = await findSession(rpc, sessionId)
    if (session.activeExecutionId) return { status: 'busy', sessionId }

    let receipt
    try {
      submitted = true
      receipt = await rpc.request('agent.messages.send', {
        commandId, sessionId, text, expectedIdleRevision: session.idleRevision ?? session.historyRevision
      })
    } catch (error) {
      return { status: 'send-unconfirmed', commandId, sessionId, detail: error.message }
    }
    const deadline = Date.now() + timeoutMs
    let executionId = receipt.executionId
    if (receipt.status === 'rejected' || receipt.status === 'interrupted') {
      return { status: receipt.status, commandId, sessionId }
    }
    while (Date.now() < deadline && !reset && !rpc.closed) {
      if (latestCursor) {
        const cursor = latestCursor
        latestCursor = undefined
        await rpc.request('agent.subscriptions.ack', { subscriptionId, cursor })
      }
      if (!executionId) {
        receipt = await rpc.request('agent.commands.get', { commandId })
        executionId = receipt.executionId
        if (receipt.status === 'rejected' || receipt.status === 'interrupted') {
          return { status: receipt.status, commandId, sessionId }
        }
      }
      if (waitForInteractions && executionId && Date.now() >= nextInteractionCheck &&
          !terminal.has(settled.get(executionId)?.status)) {
        const before = new Map(interactions)
        try {
          const pending = await checkInteractions()
          // Keep notifications received while the snapshot request was in flight.
          for (const id of before.keys()) {
            if (interactions.get(id) === before.get(id) && !pending.has(id)) interactions.delete(id)
          }
          for (const [id, item] of pending) {
            if (interactions.get(id) === before.get(id)) interactions.set(id, item)
          }
        } catch {
          // Approval polling is supplementary. The execution subscription remains active.
        }
        nextInteractionCheck = Date.now() + 3000
      }
      const execution = settled.get(executionId)
      const waiting = Boolean(executionId) && !terminal.has(execution?.status) && (
        execution?.status === 'awaiting-approval' ||
        (waitForInteractions && [...interactions.values()].some(item => item.executionId === executionId && item.status === 'pending'))
      )
      if (waiting !== waitingForApproval) {
        waitingForApproval = waiting
        onApproval(waiting)
      }
      if (execution) {
        if (waiting && waitForInteractions) {
          await delay(400)
          continue
        }
        if (!waiting && !terminal.has(execution.status)) {
          await delay(400)
          continue
        }
        const result = { status: execution.status, commandId, sessionId, executionId }
        if (execution.status === 'completed' && execution.messageId) {
          return { ...result, ...(await replyText(rpc, sessionId, execution.messageId)) }
        }
        return result
      }
      await delay(400)
    }
    return { status: 'reply-pending', commandId, sessionId, executionId }
  } catch (error) {
    return { status: submitted ? 'reply-unavailable' : 'bridge-error', commandId, sessionId, detail: error.message }
  } finally {
    rpc.notifications.delete(onNotification)
    if (subscriptionId) {
      await rpc.request('agent.subscriptions.close', { subscriptionId }, 1000).catch(() => {})
    }
  }
}

const sendToSeatTool = {
  name: 'send_to_seat',
  description: 'Send a message to a Cherry Studio Agent session and return its reply. The bridge adds the PackChat sender header. Defaults to the PackChat room title. Use only when the user authorizes sending. If the send is unconfirmed or the reply is pending, check the session before retrying.',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', minLength: 1, description: 'Message to send to the Agent.' },
      sessionId: { type: 'string', minLength: 1, description: 'Optional Cherry Studio Agent session ID.' }
    },
    required: ['message'],
    additionalProperties: false
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
}

async function callMcpTool(params) {
  if (params?.name !== sendToSeatTool.name) throw new Error('Unknown MCP tool')
  const args = params.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => key !== 'message' && key !== 'sessionId') ||
      typeof args.message !== 'string' || !args.message.trim() ||
      Buffer.byteLength(args.message) > 16 * 1024 ||
      (args.sessionId !== undefined && (typeof args.sessionId !== 'string' || !args.sessionId.trim()))) {
    throw new Error('Expected a nonempty message of up to 16 KiB and an optional sessionId')
  }

  let result
  try {
    result = await withDevice(rpc => send(rpc, args.sessionId, '[PackChat via bridge]\n\n' + args.message))
  } catch (error) {
    result = { status: 'bridge-error', detail: error.message }
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
    ...(result.status === 'completed' ? {} : { isError: true })
  }
}

export async function serveMcp({
  listTools = () => [sendToSeatTool], callTool = callMcpTool, name = 'packchat-bridge'
} = {}) {
  const supportedVersions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'])
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const write = (id, payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
  let ready = false
  for await (const line of lines) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      write(null, { error: { code: -32700, message: 'Invalid JSON' } })
      continue
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      write(null, { error: { code: -32600, message: 'Invalid request' } })
      continue
    }
    const { id, method, params } = request
    if (id === undefined) {
      if (method === 'notifications/initialized') ready = true
      continue
    }

    if (method === 'initialize') {
      const version = params?.protocolVersion
      write(id, { result: {
        protocolVersion: supportedVersions.has(version) ? version : '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name, version: '0.1.0' }
      } })
    } else if (method === 'ping') {
      write(id, { result: {} })
    } else if (!ready) {
      write(id, { error: { code: -32002, message: 'Server has not been initialized' } })
    } else if (method === 'tools/list') {
      try {
        write(id, { result: { tools: await listTools() } })
      } catch (error) {
        write(id, { error: { code: -32603, message: error.message } })
      }
    } else if (method === 'tools/call') {
      try {
        write(id, { result: await callTool(params) })
      } catch (error) {
        write(id, { error: { code: -32602, message: error.message } })
      }
    } else {
      write(id, { error: { code: -32601, message: 'Method not found' } })
    }
  }
}


async function main() {
  const [command, sessionId, ...extra] = process.argv.slice(2)
  if (!command || command === '--help') {
    console.log('Commands: pair (JSON on stdin), list, send [sessionId] (message on stdin), mcp')
    return
  }
  if (!stateFile) throw new Error('Cannot locate the current user profile')
  if (extra.length || (sessionId && command !== 'send')) throw new Error('Unexpected arguments')
  const jsonl = command === 'send' && process.env.CHERRY_BRIDGE_JSONL === '1'
  let result
  switch (command) {
    case 'mcp':
      await serveMcp()
      return
    case 'pair':
      result = await pair()
      break
    case 'list':
      result = await withDevice(async rpc => {
        const sessions = []
        for await (const session of pages(rpc, 'agent.sessions.list', { limit: 30 })) {
          sessions.push({ sessionId: session.sessionId, title: session.title })
        }
        return sessions
      })
      break
    case 'send': {
      const text = await readStdin(16 * 1024)
      const timeoutMs = Number(process.env.CHERRY_BRIDGE_REPLY_TIMEOUT_MS ?? 90_000)
      result = await withDevice(rpc => send(rpc, sessionId, text, {
        timeoutMs,
        waitForInteractions: process.env.CHERRY_BRIDGE_WAIT_FOR_INTERACTIONS === '1',
        onApproval: waiting => {
          if (jsonl) console.log(JSON.stringify({ event: 'cherryApproval', waiting }))
        }
      }))
      break
    }
    default:
      throw new Error('Unknown command. Use --help.')
  }
  if (jsonl) console.log(JSON.stringify({ event: 'result', ...result }))
  else console.log(JSON.stringify(result, null, 2))
  if (command === 'send' && result.status !== 'completed') process.exitCode = 1
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
