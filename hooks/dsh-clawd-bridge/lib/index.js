// Clawd on Desk bridge for DeepSeek Harness.
//
// Public seams only:
//   - session/created, session/event, session/disposed for state
//   - sessionProjections snapshot/onChanged for context occupancy
//   - approval/request waterfall for ordinary tool approvals
//   - user-questions/request waterfall, observed only
//
// The plugin never registers or replaces userQuestions: DSH's native provider
// remains the sole owner of ask_user_question. The observer below only tells
// Clawd that a session is blocked on a question, then releases the request
// unchanged so the native answerer still decides.

import { randomUUID } from 'node:crypto'
import { postState, requestPermission } from './clawd-client.js'

export const name = 'dsh-clawd-bridge'

const AGENT_ID = 'deepseek-harness'
const HOOK_SOURCE = 'dsh-plugin'
const DESKTOP_CARRIER = 'desktop'
const SESSION_PREFIX = `${AGENT_ID}:`
const MAX_QUEUE_PER_SESSION = 32
const DEFAULT_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000
const TITLE_MAX = 80
const TEXT_MAX = 500

const CRITICAL_EVENTS = new Set([
  'SessionStart',
  'PostToolUseFailure',
  'Stop',
  'StopFailure',
  'SessionEnd',
])

function boundedText(value, max = TEXT_MAX) {
  if (typeof value !== 'string') return ''
  const clean = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return Array.from(clean).slice(0, max).join('')
}

// The carrier is read once, at apply time, from the boot-provided profile
// context. DSH provides the context before config-tree plugins are mounted, so
// `profileContext.name` is already available. Only the exact "desktop" name
// counts; a missing context, a throw, "web", or any other value is unknown and
// must not be reported as the desktop carrier.
export function resolveProfileCarrier(ctx) {
  let profileName
  try {
    profileName = ctx?.profileContext?.name
  } catch {
    return null
  }
  return typeof profileName === 'string' && profileName === DESKTOP_CARRIER
    ? DESKTOP_CARRIER
    : null
}

export function canonicalSessionId(value) {
  const raw = boundedText(value, 200)
  if (!raw) return `${SESSION_PREFIX}default`
  return raw.startsWith(SESSION_PREFIX) ? raw : `${SESSION_PREFIX}${raw}`
}

function sessionFields(session) {
  const rawId = session?.id
  const cwd = boundedText(session?.header?.cwd, 4096)
  const headless = session?.header?.origin === 'subagent'
  return {
    session_id: canonicalSessionId(rawId),
    ...(cwd ? { cwd } : {}),
    ...(headless ? { headless: true } : {}),
    ...(headless ? { recap_is_subagent: true } : {}),
  }
}

export function statePayload(session, mapping, sequence = {}, carrier = null) {
  return {
    agent_id: AGENT_ID,
    hook_source: HOOK_SOURCE,
    agent_pid: process.pid,
    ...(carrier === DESKTOP_CARRIER ? { dsh_carrier: DESKTOP_CARRIER } : {}),
    ...sessionFields(session),
    state: mapping.state,
    event: mapping.event,
    ...(mapping.toolName ? { tool_name: boundedText(mapping.toolName, 160) } : {}),
    ...(mapping.title ? { session_title: boundedText(mapping.title, TITLE_MAX) } : {}),
    ...(mapping.contextUsage ? { context_usage: mapping.contextUsage } : {}),
    ...(Number.isSafeInteger(sequence.eventSeq) && sequence.eventSeq >= 0
      ? { event_seq: sequence.eventSeq }
      : {}),
    ...(Number.isSafeInteger(sequence.sessionSeq) && sequence.sessionSeq >= 0
      ? { session_seq: sequence.sessionSeq }
      : {}),
  }
}

// DSH's own ContextMeter displays this projection as a reference occupancy.
// The next-request estimate is preferred over the last provider sample.
export function contextUsageFromPressure(pressure) {
  if (!pressure || typeof pressure !== 'object') return null
  const used = pressure.projectedTokens ?? pressure.pressureTokens
  const limit = pressure.contextWindow
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(limit) || limit <= 0) return null
  return {
    used,
    limit,
    percent: Math.max(0, Math.min(100, Math.round(used / limit * 100))),
  }
}

// A pending question is a side channel: DSH keeps the answer and the option
// list, Clawd only needs to know the agent is blocked on the user. No request
// body (prompt text, labels, answers) is copied here on purpose.
export function questionPayload(session, carrier = null, phase = 'request') {
  const rawId = session?.id
  if (!rawId) return null
  return {
    agent_id: AGENT_ID,
    hook_source: HOOK_SOURCE,
    ...sessionFields(session),
    ...(carrier === DESKTOP_CARRIER ? { dsh_carrier: DESKTOP_CARRIER } : {}),
    dsh_question: { phase },
  }
}

// Metadata (title / context occupancy) only annotates an existing session and
// deliberately never carries the carrier: a metadata-only request must not be
// able to change where a session came from.
export function metadataPayload(session, metadata = {}) {
  const title = boundedText(metadata.title, TITLE_MAX)
  const hasContextPressure = Object.hasOwn(metadata, 'contextPressure')
  const contextUsage = contextUsageFromPressure(metadata.contextPressure)
  if (!title && !hasContextPressure) return null
  return {
    agent_id: AGENT_ID,
    hook_source: HOOK_SOURCE,
    agent_pid: process.pid,
    ...sessionFields(session),
    metadata_only: true,
    ...(title ? { session_title: title } : {}),
    ...(hasContextPressure ? { context_usage: contextUsage } : {}),
  }
}

export function mapSessionEvent(event) {
  const type = event?.type
  if (type === 'turn/start') return { event: 'UserPromptSubmit', state: 'thinking' }
  if (type === 'tool/call') {
    return { event: 'PreToolUse', state: 'working', toolName: event?.data?.name }
  }
  if (type === 'tool/result') {
    const content = event?.data?.message?.content
    // 0.2.x marks a failed result on the message; 0.1.x marks it on the content item.
    const messageFlagged = event?.data?.message?.isError === true
    const contentFlagged = Array.isArray(content) && content.some((item) => item?.isError === true)
    const failed = Boolean(event?.data?.error) || messageFlagged || contentFlagged
    return failed
      ? { event: 'PostToolUseFailure', state: 'error' }
      : { event: 'PostToolUse', state: 'working' }
  }
  if (type === 'turn/end') {
    const rawReason = event?.data?.reason
    const reasonKind = boundedText(
      rawReason && typeof rawReason === 'object' ? rawReason.kind : rawReason,
      80,
    ).toLowerCase()
    return reasonKind === 'error'
      ? { event: 'StopFailure', state: 'error' }
      : { event: 'Stop', state: 'attention' }
  }
  return null
}

export function buildApprovalPayload(req, carrier = null) {
  const session = req?.agent?.session
  const rawId = session?.id ?? req?.agent?.id
  const cwd = boundedText(session?.header?.cwd, 4096)
  const callId = boundedText(req?.callId, 200)
  const headless = session?.header?.origin === 'subagent'
  return {
    agent_id: AGENT_ID,
    hook_source: HOOK_SOURCE,
    hook_event_name: 'PermissionRequest',
    session_id: canonicalSessionId(rawId),
    ...(carrier === DESKTOP_CARRIER ? { dsh_carrier: DESKTOP_CARRIER } : {}),
    tool_name: boundedText(req?.toolName, 160) || 'unknown',
    tool_use_id: callId || randomUUID(),
    tool_input: {},
    reason: boundedText(req?.reason, TEXT_MAX),
    agent_pid: process.pid,
    ...(cwd ? { cwd } : {}),
    ...(headless ? { headless: true } : {}),
  }
}

export function createStateSender(signal, postStateImpl = postState) {
  const queues = new Map()

  function compact(queue, payload) {
    if (payload.metadata_only) {
      const last = queue[queue.length - 1]
      if (last?.metadata_only) {
        queue[queue.length - 1] = { ...last, ...payload }
        return true
      }
      if (queue.length >= MAX_QUEUE_PER_SESSION) {
        const lifecycleBoundary = queue.findLastIndex((item) =>
          item.event === 'SessionStart' || item.event === 'SessionEnd')
        const oldMetadata = queue.findLastIndex((item, index) =>
          index > lifecycleBoundary && item.metadata_only)
        if (oldMetadata !== -1) {
          queue.push({ ...queue.splice(oldMetadata, 1)[0], ...payload })
          return true
        }
        const replaceable = queue.findIndex((item) => !CRITICAL_EVENTS.has(item.event))
        if (replaceable === -1) return false
        queue.splice(replaceable, 1)
        queue.push(payload)
        return true
      }
    }
    if (queue.length < MAX_QUEUE_PER_SESSION) {
      queue.push(payload)
      return true
    }
    if (!CRITICAL_EVENTS.has(payload.event)) return false
    const replaceable = queue.findIndex((item) => !CRITICAL_EVENTS.has(item.event))
    if (replaceable !== -1) {
      queue.splice(replaceable, 1)
      queue.push(payload)
      return true
    }
    // A queue made entirely of critical state is only possible through
    // repeated equivalent transitions. Keep the newest failure/terminal
    // watermark while preserving the original SessionStart boundary.
    let coalescible = -1
    if (payload.event !== 'SessionStart') {
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        if (queue[index].event === payload.event) {
          coalescible = index
          break
        }
      }
    }
    if (coalescible === -1) return false
    queue.splice(coalescible, 1)
    queue.push(payload)
    return true
  }

  async function drain(sessionId, record) {
    if (record.draining) return
    record.draining = true
    try {
      while (!signal.aborted && record.items.length > 0) {
        const payload = record.items.shift()
        try {
          await postStateImpl(payload, { signal })
        } catch {
          // State observation is best-effort and may never damage the host.
        }
      }
    } finally {
      record.draining = false
      if (record.items.length === 0) queues.delete(sessionId)
    }
  }

  return {
    enqueue(payload) {
      if (signal.aborted || !payload?.session_id) return false
      let record = queues.get(payload.session_id)
      if (!record) {
        record = { draining: false, items: [] }
        queues.set(payload.session_id, record)
      }
      const accepted = compact(record.items, payload)
      if (accepted) void drain(payload.session_id, record)
      return accepted
    },
    clear() {
      queues.clear()
    },
  }
}

function linkAbortSignals(signals) {
  const controller = new AbortController()
  const listeners = []
  const abort = () => controller.abort()
  for (const signal of signals) {
    if (!signal || typeof signal.addEventListener !== 'function') continue
    if (signal.aborted) {
      abort()
      break
    }
    signal.addEventListener('abort', abort, { once: true })
    listeners.push(signal)
  }
  return {
    signal: controller.signal,
    cleanup() {
      for (const signal of listeners) signal.removeEventListener('abort', abort)
    },
  }
}

function isDecisiveDownstreamOutcome(value) {
  return value !== undefined && value !== null && value !== 'unavailable'
}

export function createApprovalHandler(
  requestPermissionImpl = requestPermission,
  permissionTimeoutMs = DEFAULT_PERMISSION_TIMEOUT_MS,
  lifetimeSignal = null,
  carrier = null,
) {
  return async (req, next) => {
    const originalSignal = req?.signal
    if (originalSignal?.aborted) return 'cancelled'
    // A plugin reload/dispose only removes this answerer. It must not claim
    // that the DSH asker cancelled the approval; continue to the next
    // waterfall listener so the native/web answerer can take over.
    if (lifetimeSignal?.aborted) return next()

    const bubbleController = new AbortController()
    const forwarded = new AbortController()
    const linked = linkAbortSignals([originalSignal, lifetimeSignal, bubbleController.signal])
    let forwardedLink = null
    let attachedForwardedSignal = false
    const canAttachSignal = Boolean(req && typeof req === 'object')
    const hadOwnSignal = canAttachSignal && Object.prototype.hasOwnProperty.call(req, 'signal')
    if (canAttachSignal) {
      let forwardedSignal = forwarded.signal
      if (originalSignal !== undefined) {
        if (typeof AbortSignal?.any === 'function' && originalSignal instanceof AbortSignal) {
          forwardedSignal = AbortSignal.any([originalSignal, forwarded.signal])
        } else {
          forwardedLink = linkAbortSignals([originalSignal, forwarded.signal])
          forwardedSignal = forwardedLink.signal
        }
      }
      try {
        req.signal = forwardedSignal
        attachedForwardedSignal = req.signal === forwardedSignal
      } catch {
        attachedForwardedSignal = false
      }
      if (!attachedForwardedSignal && forwardedLink) {
        try {
          forwardedLink.cleanup()
        } catch {
          // Ignore non-standard signal cleanup failures.
        }
        forwardedLink = null
      }
    }

    let rawBubblePromise
    try {
      rawBubblePromise = Promise.resolve(
        requestPermissionImpl(buildApprovalPayload(req, carrier), {
          signal: linked.signal,
          timeoutMs: permissionTimeoutMs,
        }),
      )
    } catch {
      rawBubblePromise = Promise.resolve({ kind: 'no-decision' })
    }
    const bubbleSettled = rawBubblePromise.then(
      (answer) => ({ side: 'bubble', ok: true, answer }),
      () => ({ side: 'bubble', ok: true, answer: { kind: 'no-decision' } }),
    )

    if (!attachedForwardedSignal) {
      // Cannot attach a cancellable forwarded signal (e.g. frozen or read-only
      // req.signal), so fall back to sequential execution: resolve the Clawd
      // bubble first and invoke next() only on no-decision or plugin disposal
      // so downstream never lingers with an uncancellable approval card.
      try {
        const bubble = await bubbleSettled
        if (originalSignal?.aborted) return 'cancelled'
        if (lifetimeSignal?.aborted) return next()
        if (bubble.answer?.kind === 'cancelled') return 'cancelled'
        if (bubble.answer?.kind === 'decision') {
          return bubble.answer.decision === 'allow' ? 'allowed-once' : 'rejected'
        }
        return next()
      } finally {
        linked.cleanup()
      }
    }

    const restoreForwardedSignal = () => {
      try {
        if (forwardedLink) forwardedLink.cleanup()
      } catch {
        // Ignore non-standard signal cleanup failures.
      }
      if (canAttachSignal) {
        try {
          if (hadOwnSignal) req.signal = originalSignal
          else delete req.signal
        } catch {
          // Ignore non-configurable/frozen request objects.
        }
      }
    }

    // Invoke downstream immediately so DSH's desktop and remote channels run
    // in parallel with the Clawd bubble; first decisive answer wins. Keep the
    // forwarded signal attached until downstream settles so async listeners
    // that await before reading req.signal still observe cancellation.
    const downstreamSettled = Promise.resolve()
      .then(() => {
        if (originalSignal?.aborted || forwarded.signal.aborted) return 'cancelled'
        return next()
      })
      .then(
        (value) => ({ side: 'downstream', ok: true, value }),
        (error) => ({ side: 'downstream', ok: false, error }),
      )
    downstreamSettled.finally(restoreForwardedSignal).catch(() => {})

    const resolveFromDownstream = (downstream) => {
      if (originalSignal?.aborted) return 'cancelled'
      if (!downstream.ok) throw downstream.error
      return downstream.value
    }

    try {
      const first = await Promise.race([bubbleSettled, downstreamSettled])
      if (first.side === 'downstream') {
        if (originalSignal?.aborted) {
          bubbleController.abort()
          return 'cancelled'
        }
        if (first.ok && isDecisiveDownstreamOutcome(first.value)) {
          bubbleController.abort()
          return first.value
        }
        // Downstream returned `unavailable` (or failed) while the bubble is
        // still open — wait for the bubble before falling back to downstream.
        const bubble = await bubbleSettled
        if (originalSignal?.aborted) return 'cancelled'
        if (lifetimeSignal?.aborted) return resolveFromDownstream(first)
        if (bubble.answer?.kind === 'cancelled') return 'cancelled'
        if (bubble.answer?.kind === 'decision') {
          return bubble.answer.decision === 'allow' ? 'allowed-once' : 'rejected'
        }
        return resolveFromDownstream(first)
      }

      // Bubble settled first.
      if (originalSignal?.aborted) return 'cancelled'
      if (lifetimeSignal?.aborted) {
        return resolveFromDownstream(await downstreamSettled)
      }
      if (first.answer?.kind === 'cancelled') {
        forwarded.abort()
        return 'cancelled'
      }
      if (first.answer?.kind === 'decision') {
        forwarded.abort()
        return first.answer.decision === 'allow' ? 'allowed-once' : 'rejected'
      }
      return resolveFromDownstream(await downstreamSettled)
    } finally {
      linked.cleanup()
    }
  }
}

// Builds the public-seam observer set for one plugin generation. `sender` is
// the only outbound dependency, so tests can inject a recording sender without
// touching the network; apply() wires these into the DSH context and owns
// disposal.
export function createSessionObservers(sender, options = {}) {
  const lifetimeSignal = options.lifetimeSignal || null
  const permissionTimeoutMs = Number.isFinite(options.permissionTimeoutMs)
    ? options.permissionTimeoutMs
    : DEFAULT_PERMISSION_TIMEOUT_MS
  const requestPermissionImpl = typeof options.requestPermissionImpl === 'function'
    ? options.requestPermissionImpl
    : requestPermission
  // The carrier travels with the observer set instead of module scope so two
  // plugin instances (or a reload) can never leak one context's profile into
  // the other's payloads.
  const carrier = options.carrier === DESKTOP_CARRIER ? DESKTOP_CARRIER : null
  let projectionRegistry = null

  const safely = (work) => (...args) => {
    if (lifetimeSignal?.aborted) return
    try {
      work(...args)
    } catch {
      // session/created synchronous throws veto and roll back DSH session
      // publication. Every observer boundary is intentionally non-throwing.
    }
  }

  // A title is not a one-time fact: DSH regenerates it after later prompts and
  // the user can rename the session, while a Clawd that was not listening (or
  // was restarting) never retries the missed `session/title` POST. Read the
  // folded, last-wins projection instead of trusting incremental events, so any
  // reported lifecycle event re-supplies the title that is current right now.
  const currentSessionTitle = (session) => {
    try {
      return projectionRegistry?.snapshot(session, ['title'])?.values?.title
    } catch {
      return undefined
    }
  }

  const handleSessionCreated = safely((session) => {
    let metadata = null
    try {
      metadata = projectionRegistry?.snapshot(session, ['title', 'contextPressure'])?.values
    } catch {
      // An optional projection must never veto DSH session creation.
    }
    const contextUsage = contextUsageFromPressure(metadata?.contextPressure)
    sender.enqueue(statePayload(session, {
      event: 'SessionStart',
      state: 'idle',
      title: metadata?.title,
      contextUsage,
    }, { sessionSeq: session?.seq }, carrier))
    if (!contextUsage) {
      // A resumed session may still have an old Clawd context value. Match
      // DSH's ContextMeter, which hides occupancy without both operands.
      sender.enqueue(metadataPayload(session, { contextPressure: metadata?.contextPressure }))
    }
  })

  const handleSessionEvent = safely((session, event) => {
    if (event?.type === 'session/title') {
      const titlePayload = metadataPayload(session, { title: event?.data?.title })
      if (titlePayload) sender.enqueue(titlePayload)
    }
    const mapping = mapSessionEvent(event)
    if (!mapping) return
    const title = currentSessionTitle(session)
    const payloadMapping = title ? { ...mapping, title } : mapping
    sender.enqueue(statePayload(session, payloadMapping, { eventSeq: event?.seq }, carrier))
  })

  // Waterfall observer: the return value is DSH's answer, so this must stay
  // synchronous, swallow every failure, and hand the request straight back.
  // Clawd can never change what the user sees or answers here. Open questions
  // are counted per session so resolved fires only after the last one settles;
  // in code mode the next lifecycle event waits for the whole program to finish,
  // so answering closes the reminder card itself.
  const openQuestions = new Map()

  const reportQuestion = safely((session, phase) => {
    const payload = questionPayload(session, carrier, phase)
    if (payload) sender.enqueue(payload)
  })

  const handleUserQuestion = (request, next) => {
    const release = typeof next === 'function' ? next : () => undefined
    let session
    let sessionId
    try {
      session = request?.agent?.session
      sessionId = session?.id
    } catch {
      return release()
    }
    if (!sessionId) return release()
    openQuestions.set(sessionId, (openQuestions.get(sessionId) || 0) + 1)
    reportQuestion(session, 'request')
    const settled = () => {
      const remaining = (openQuestions.get(sessionId) || 1) - 1
      if (remaining > 0) {
        openQuestions.set(sessionId, remaining)
        return
      }
      openQuestions.delete(sessionId)
      reportQuestion(session, 'resolved')
    }
    let answer
    try {
      answer = release()
    } catch (error) {
      settled()
      throw error
    }
    // Promise.resolve takes both plain values and promises, so either kind of
    // settlement counts as answered.
    Promise.resolve(answer).then(settled, settled)
    return answer
  }

  const handleSessionDisposed = safely((session) => {
    const title = currentSessionTitle(session)
    sender.enqueue(statePayload(session, {
      event: 'SessionEnd',
      state: 'sleeping',
      ...(title ? { title } : {}),
    }, { sessionSeq: session?.seq }, carrier))
  })

  const attachProjections = (projectionCtx) => {
    const registry = projectionCtx?.sessionProjections
    if (!registry || typeof registry.onChanged !== 'function') return
    projectionRegistry = registry
    const unsubscribe = registry.onChanged(safely((session, key, value) => {
      if (key !== 'contextPressure') return
      const payload = metadataPayload(session, { contextPressure: value })
      if (payload) sender.enqueue(payload)
    }))
    projectionCtx.effect(() => () => {
      if (typeof unsubscribe === 'function') unsubscribe()
      if (projectionRegistry === registry) projectionRegistry = null
    }, 'clawd projection detachment')
  }

  const attachApproval = (approvalCtx) => {
    if (!approvalCtx || typeof approvalCtx.on !== 'function') return
    approvalCtx.on(
      'approval/request',
      createApprovalHandler(requestPermissionImpl, permissionTimeoutMs, lifetimeSignal, carrier),
      { prepend: true },
    )
  }

  return {
    handleSessionCreated,
    handleSessionEvent,
    handleSessionDisposed,
    handleUserQuestion,
    attachProjections,
    attachApproval,
  }
}

export function apply(ctx, config = {}) {
  if (
    !ctx
    || typeof ctx.on !== 'function'
    || typeof ctx.inject !== 'function'
    || typeof ctx.effect !== 'function'
  ) return
  const generation = new AbortController()
  const sender = createStateSender(generation.signal)
  const permissionTimeoutMs = Number.isFinite(config.permissionTimeoutMs)
    ? Math.max(1000, config.permissionTimeoutMs)
    : DEFAULT_PERMISSION_TIMEOUT_MS
  const observers = createSessionObservers(sender, {
    lifetimeSignal: generation.signal,
    permissionTimeoutMs,
    carrier: resolveProfileCarrier(ctx),
  })

  ctx.on('session/created', observers.handleSessionCreated)
  ctx.on('session/event', observers.handleSessionEvent)
  ctx.on('session/disposed', observers.handleSessionDisposed)
  // Prepend so DSH's own UI (api-remotes), which never calls next(), cannot
  // consume the question before Clawd sees it. The observer still always calls
  // next() immediately and returns its answer unchanged, so answering stays
  // with DSH's native provider.
  ctx.on('user-questions/request', observers.handleUserQuestion, { prepend: true })

  ctx.inject(['sessionProjections'], observers.attachProjections)
  ctx.inject(['approval'], observers.attachApproval)

  ctx.effect(() => () => {
    generation.abort()
    sender.clear()
  }, 'clawd bridge disposal')
}

export default apply
