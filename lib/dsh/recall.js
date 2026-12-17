// Automatic recall: one durable user/message (`form: 'recall'`) per new user input,
// admitted through `agent/pre-step` with `{ prepend: true }`. Uses an async ProjectionHandle
// (no deprecated keyed stateOf) and stays silent on fresh no-match turns.
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { renderRecords } from '../core/render.js'
import { STATUS } from '../core/service.js'

export const RECALL_SOURCE = 'plugin:dsh-relink'
export const LEGACY_RECALL_SOURCES = Object.freeze(new Set([RECALL_SOURCE, 'dsh-memory-team']))
const lastSchema = z.object({ digest: z.string(), records: z.number().int().nonnegative(), status: z.string() }).nullable()

/** Tracks the most recent recall in visible context; compaction forgets it. Never throws. */
export const recallProjection = {
  // Keep the historical projection key so existing session logs refold cleanly on upgrade.
  key: 'dshMemoryTeamRecall', stateVersion: 2, stateSchema: z.object({ last: lastSchema, faults: z.number().int().nonnegative() }),
  init: () => ({ last: null, faults: 0 }),
  apply(state, event) {
    try {
      if (typeof event.type === 'string' && event.type.startsWith('compaction/')) return state.last ? { ...state, last: null } : state
      if (event.type !== 'user/message' || !LEGACY_RECALL_SOURCES.has(event.data?.source?.kind)) return state
      const recall = event.data.source.recall
      // Recall messages written by 0.5.x carry no digest; treat them as records to supersede.
      const last = recall && typeof recall.digest === 'string'
        ? { digest: recall.digest, records: Number(recall.records) || 0, status: String(recall.status ?? 'ok') }
        : { digest: 'legacy', records: 1, status: 'ok' }
      return { ...state, last }
    } catch { return { ...state, faults: state.faults + 1 } }
  },
}

const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)

/** Decide what, if anything, to add for this input. Returns { text, recall } or null. */
export function recallMessage({ project, warning, result, last, budget }) {
  // Inert when a project is outside optInOnly paths.
  if (result.status === STATUS.noMatch && result.diagnostics?.opted_in === false) return null
  const label = project ?? (result.diagnostics?.host ? `remote:${result.diagnostics.host}` : 'unknown')
  const keys = result.records.map(record => [record.key, record.revision, record.version_id ?? null, record.stale ?? null])
  const digest = digestOf([label, result.status, keys, result.diagnostics?.code ?? null, result.diagnostics?.degraded ?? null])
  const recall = { digest, records: result.records.length, status: result.status }
  const prefix = `Current project: ${label}.${warning ? ' A Git repository at the home or filesystem root was ignored; using the working directory. Set projectRoot explicitly to share that scope.' : ''}`
  if (last?.digest === digest) {
    if (!result.records.length) return null
    return { recall, text: `<dsh_memory>\n${prefix} Project memory for this request is unchanged since the previous recall in this session (${result.records.map(r => `${r.key} revision ${r.revision}`).join(', ')}); the same caveats apply.\n</dsh_memory>` }
  }
  if (result.status === STATUS.withheld || result.status === STATUS.unavailable || (result.status === STATUS.degraded && !result.records.length)) {
    const code = result.diagnostics?.code ?? result.diagnostics?.degraded ?? 'unknown'
    return { recall, text: `<dsh_memory>\n${prefix} Project memory is ${result.status} (${code}). Continue without recalled memory; this is not evidence that no memory exists. Earlier recalled records may be stale.\n</dsh_memory>` }
  }
  if (!result.records.length) {
    // Stay silent on fresh or repeated no-match turns; only supersede when earlier records were shown.
    if (!last || !last.records) return null
    return { recall, text: `<dsh_memory>\n${prefix} Project memory has no matching current records for this request. Earlier recalled records may be stale; verify earlier conclusions against current evidence.\n</dsh_memory>` }
  }
  const head = `${prefix} This recall supersedes earlier recall in this session.${result.status === STATUS.degraded ? ` Memory is degraded (${result.diagnostics?.degraded}); some notes may be missing.` : ''}`
  const overhead = '<dsh_memory>\n\n</dsh_memory>'.length
  const body = renderRecords(result.records, Math.max(0, budget - head.length - overhead - 1))
  return body ? { recall, text: `<dsh_memory>\n${head}\n${body}\n</dsh_memory>`.slice(0, budget) } : null
}

export function installRecall(ctx, { search, resolveScope, recallHandle, config, active, logger }) {
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!active() || decision.kind !== 'enter') return decision
    const prompts = (decision.messages ?? payload.messages ?? []).filter(message => message?.source?.kind === 'user')
    if (!prompts.length) return decision
    const query = prompts
      .flatMap(message => message.content ?? [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .slice(0, 4000)
    if (!query.trim()) return decision
    try {
      const scope = await resolveScope(payload)
      const result = await search(scope, query, payload.signal)
      payload.signal.throwIfAborted()
      if (!active()) return decision
      const last = recallHandle.stateOf(payload.agent.session)?.last ?? null
      const message = recallMessage({ project: scope.project, warning: scope.warning, result, last, budget: config.recallChars })
      if (!message) return decision
      return {
        ...decision,
        messages: [...decision.messages, Object.freeze({
          id: randomUUID(),
          role: 'user',
          source: Object.freeze({ kind: RECALL_SOURCE, form: 'recall', recall: Object.freeze(message.recall) }),
          content: Object.freeze([Object.freeze({ type: 'text', text: message.text })]),
        })],
      }
    } catch (error) {
      if (payload.signal.aborted) throw error
      logger.warn('Project memory recall unavailable (%s); continuing without recall', error.code || error.name)
      return decision
    }
  }, { prepend: true })
}
