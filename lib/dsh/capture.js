// Task record extraction from DSH 0.3.x session logs using async `session.readEvents()`.
// Respects `session.inheritedEventCount` so forked sessions never re-archive parent turns,
// and reconstructs the exact (cwd, host) active at `turn/end` so live capture and replay
// share one identical path bound to the original turn's host and checkout directory.

const MEMORY_TAG = /<dsh_memory>[\s\S]*?<\/dsh_memory>/g

async function readEventsRange(session, fromSeq, toSeqExclusive) {
  if (typeof session.readEvents === 'function') return await session.readEvents(fromSeq, toSeqExclusive)
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents(fromSeq, toSeqExclusive)
  const out = []
  for (let seq = fromSeq; seq < toSeqExclusive; seq++) {
    const event = session.eventAt?.(seq)
    if (event) out.push(event)
  }
  return out
}

function stripMemoryBlock(text) {
  return String(text ?? '').replace(MEMORY_TAG, '').trim()
}

function turnOriginAt(header, events, endIndex) {
  let cwd = header?.cwd ?? null
  let host = null
  for (let i = 0; i < endIndex; i++) {
    const event = events[i]
    if (event?.type !== 'workspace-root/change') continue
    if (typeof event.data?.cwd === 'string' && event.data.cwd) cwd = event.data.cwd
    if (event.data?.host === undefined || event.data?.host === null) host = null
    else if (event.data.host && typeof event.data.host === 'object') host = { id: String(event.data.host.id), cwd: event.data.host.cwd ?? cwd }
  }
  return { cwd, host }
}

function extractFromWindow(session, events, endIndex, end, inherited, workingDirectory) {
  const turnNum = end.data?.turn
  let startIndex = -1
  for (let i = endIndex - 1; i >= 0; i--) {
    const event = events[i]
    if (!event) continue
    if (event.type === 'turn/start' && event.data?.turn === turnNum) {
      if ((event.seq ?? i) < inherited) return null
      startIndex = i
      break
    }
  }
  if (startIndex < 0 && inherited > 0) return null
  const slice = events.slice(startIndex + 1, endIndex)
  const prompt = slice
    .filter(e => e?.type === 'user/message' && e.data?.source?.kind === 'user')
    .flatMap(e => e.data?.content ?? [])
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => stripMemoryBlock(b.text))
    .filter(Boolean)
    .join('\n')
  if (!prompt.trim()) return null
  const reply = slice
    .filter(e => e?.type === 'assistant/message')
    .map(e => (e.data?.message?.content ?? [])
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n'))
    .filter(Boolean)
    .at(-1) ?? ''
  const origin = turnOriginAt(session.header, events, endIndex)
  let cwd = origin.cwd
  let host = origin.host
  if (!cwd && workingDirectory?.get) {
    try { cwd = workingDirectory.get(session) } catch { /* ignore unavailable wd */ }
  }
  if (!host && workingDirectory?.host) {
    try {
      const activeHost = workingDirectory.host(session)
      if (activeHost && endIndex === events.length) host = activeHost
    } catch { /* ignore unavailable wd */ }
  }
  return {
    prompt,
    reply,
    status: String(end.data?.reason?.kind ?? 'unknown').replace(/[^\w-]/g, '').slice(0, 40) || 'unknown',
    tools: slice.filter(e => e?.type === 'tool/call').map(e => String(e.data?.name ?? 'unknown')),
    sessionId: session.header.id,
    turn: turnNum,
    endSeq: end.seq,
    time: end.time,
    cwd,
    host,
  }
}

/**
 * Extract one finished turn at `turn/end`, or null for subagents, forked inherited turns
 * and turns without a text request.
 */
export async function extractTurn(session, end, { workingDirectory = null } = {}) {
  if (!session?.header || !end) return null
  if (session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0) return null
  const inherited = Number.isInteger(session.inheritedEventCount) && session.inheritedEventCount > 0 ? session.inheritedEventCount : 0
  if (!Number.isInteger(end.seq) || end.seq < inherited) return null
  const events = await readEventsRange(session, 0, end.seq)
  return extractFromWindow(session, events, events.length, end, inherited, workingDirectory)
}

/**
 * Extract all own completed turns from a session log for replay through the exact same
 * `turn/end` archival path.
 */
export async function extractCompletedTurns(session, { workingDirectory = null } = {}) {
  if (!session?.header) return []
  if (session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0) return []
  const inherited = Number.isInteger(session.inheritedEventCount) && session.inheritedEventCount > 0 ? session.inheritedEventCount : 0
  const total = Number.isInteger(session.seq) ? session.seq : 0
  const events = await readEventsRange(session, 0, total)
  const turns = []
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!event || event.type !== 'turn/end') continue
    if ((event.seq ?? i) < inherited) continue
    const turn = extractFromWindow(session, events, i, event, inherited, workingDirectory)
    if (turn) turns.push(turn)
  }
  return turns
}
