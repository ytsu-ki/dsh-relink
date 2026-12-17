// Optional read-only turn timing and counter projection for `workflow_status`.
// Disabled by default (`enableWorkflowStatus: false`). Adds no system-prompt section,
// no reminders and no workflow-specific injections.
import { z } from 'zod'

const number = z.number().finite().nonnegative()
const callSchema = z.object({ id: z.string(), name: z.string(), kind: z.string(), nested: z.boolean() })
const timingKeys = ['modelPhaseMs', 'toolWindowMs', 'approvalWaitMs', 'questionWaitMs', 'backgroundWaitMs', 'intentionalWaitMs']
// Exclusive attribution: each instant belongs to the first active category in this order.
const exclusiveKeys = ['approval', 'question', 'background', 'intentional', 'tool', 'model', 'other']

const stateSchema = z.object({
  inherited: number, turn: number, start: number, through: number, ended: z.boolean(), modelOpen: z.boolean(),
  steps: number, workSteps: number, stepCalls: number, stepWork: z.boolean(),
  outputTokens: number, peakOutputTokens: number, failedAttempts: number, retries: number,
  transportRetries: number, toolCalls: number,
  calls: z.array(callSchema), approvals: z.array(z.string()),
  reasoningChars: number, textChars: number, argumentChars: number,
  ...Object.fromEntries(timingKeys.map(key => [key, number])),
  exclusive: z.object(Object.fromEntries(exclusiveKeys.map(key => [key, number]))),
  faults: number,
})

function initial(inherited = 0) {
  return {
    inherited, turn: 0, start: 0, through: 0, ended: true, modelOpen: false,
    steps: 0, workSteps: 0, stepCalls: 0, stepWork: false,
    outputTokens: 0, peakOutputTokens: 0, failedAttempts: 0, retries: 0, transportRetries: 0,
    toolCalls: 0, calls: [], approvals: [],
    reasoningChars: 0, textChars: 0, argumentChars: 0,
    ...Object.fromEntries(timingKeys.map(key => [key, 0])),
    exclusive: Object.fromEntries(exclusiveKeys.map(key => [key, 0])),
    faults: 0,
  }
}

function activeCategory(state, kinds) {
  if (state.approvals.length) return 'approval'
  for (const kind of ['question', 'background', 'intentional']) if (kinds.has(kind)) return kind
  if (state.calls.length) return 'tool'
  return state.modelOpen ? 'model' : 'other'
}

export function toolKind(name, args) {
  if (/^(ask_user_question|ask_user|request_user_input)$/.test(name)) return 'question'
  if (/^(job_output|wait_job|wait_for_job|wait_agent|wait_agents|wait_threads|list_agents)$/.test(name)) return 'background'
  if (/^(sleep|wait_for_messages)$/.test(name)) return 'intentional'
  if (['bash', 'exec_command', 'shell'].includes(name)) {
    try {
      const input = typeof args === 'string' ? JSON.parse(args) : args
      const command = input?.command ?? input?.cmd
      // Only recognize a pure wait with an optional literal echo, never an arbitrary shell pipeline.
      if (typeof command === 'string' && /^\s*(?:\/bin\/)?sleep\s+\d+(?:\.\d+)?\s*(?:;\s*echo\s+[\w .-]+)?\s*$/.test(command)) return 'intentional'
    } catch { /* Unknown shell arguments remain ordinary tool work. */ }
  }
  return 'tool'
}

function advance(state, time) {
  if (state.ended || time <= state.through) return state
  const delta = time - state.through
  const kinds = new Set(state.calls.map(call => call.kind))
  const category = activeCategory(state, kinds)
  return {
    ...state, through: time,
    exclusive: { ...state.exclusive, [category]: state.exclusive[category] + delta },
    modelPhaseMs: state.modelPhaseMs + (state.modelOpen ? delta : 0),
    toolWindowMs: state.toolWindowMs + (state.calls.length ? delta : 0),
    approvalWaitMs: state.approvalWaitMs + (state.approvals.length ? delta : 0),
    questionWaitMs: state.questionWaitMs + (kinds.has('question') ? delta : 0),
    backgroundWaitMs: state.backgroundWaitMs + (kinds.has('background') ? delta : 0),
    intentionalWaitMs: state.intentionalWaitMs + (kinds.has('intentional') ? delta : 0),
  }
}

function startCall(state, id, name, args, nested) {
  if (state.calls.some(call => call.id === id)) return state
  const kind = toolKind(name, args)
  const wrapper = name === 'run_code'
  return {
    ...state,
    toolCalls: state.toolCalls + (wrapper ? 0 : 1),
    stepCalls: state.stepCalls + (wrapper ? 0 : 1),
    stepWork: state.stepWork || (!wrapper && kind === 'tool' && name !== 'workflow_status'),
    calls: [...state.calls, { id, name, kind, nested }],
  }
}

function finishCall(state, id) {
  const calls = state.calls.filter(entry => entry.id !== id)
  return calls.length === state.calls.length ? state : { ...state, calls }
}

const events = new Set([
  'turn/start', 'turn/end', 'step/start', 'step/end', 'assistant/message', 'assistant/attempt',
  'tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch',
  'approval/asked', 'approval/decided', 'llm/retry',
])

export const efficiencyProjection = {
  // Keep historical key for checkpoint compatibility; bumped stateVersion for the lean read-only schema.
  key: 'dshMemoryTeamEfficiency', stateVersion: 4, stateSchema,
  init: (_header, inherited) => initial(inherited),
  apply(state, event) {
    try { return applyEvent(state, event) }
    catch { return { ...state, faults: (state.faults ?? 0) + 1 } }
  },
}

const str = value => typeof value === 'string'

function applyEvent(state, event) {
  if (!Number.isFinite(event?.seq) || event.seq < state.inherited || !events.has(event.type) || !Number.isFinite(event.time)) return state
  const d = event.data && typeof event.data === 'object' ? event.data : {}
  if (event.type === 'turn/start') {
    return { ...initial(state.inherited), turn: Number.isFinite(d.turn) && d.turn >= 0 ? d.turn : 0, start: event.time, through: event.time, ended: false }
  }
  if (state.ended) return state
  const next = advance(state, event.time)
  switch (event.type) {
    case 'turn/end': return { ...next, ended: true, modelOpen: false, calls: [], approvals: [] }
    case 'step/start': return { ...next, steps: next.steps + 1, stepCalls: 0, stepWork: false, modelOpen: true }
    case 'step/end': return { ...next, modelOpen: false, workSteps: next.workSteps + (next.stepCalls === 0 || next.stepWork ? 1 : 0) }
    case 'assistant/message': {
      const tokens = Number.isFinite(d.usage?.outputTokens) ? Math.max(0, d.usage.outputTokens) : 0
      let reasoningChars = 0, textChars = 0, argumentChars = 0
      for (const block of Array.isArray(d.message?.content) ? d.message.content : []) {
        if (block?.type === 'reasoning') reasoningChars += str(block.text) ? block.text.length : 0
        else if (block?.type === 'text') textChars += str(block.text) ? block.text.length : 0
        else if (block?.type === 'tool-call') argumentChars += str(block.arguments) ? block.arguments.length : 0
      }
      return {
        ...next, modelOpen: false,
        outputTokens: next.outputTokens + tokens,
        peakOutputTokens: Math.max(next.peakOutputTokens, tokens),
        reasoningChars: next.reasoningChars + reasoningChars,
        textChars: next.textChars + textChars,
        argumentChars: next.argumentChars + argumentChars,
      }
    }
    case 'assistant/attempt': return { ...next, failedAttempts: next.failedAttempts + 1 }
    case 'llm/retry': return { ...next, retries: next.retries + 1, transportRetries: next.transportRetries + (d.failure?.code === 'TRANSPORT' ? 1 : 0) }
    case 'tool/call': return str(d.callId) && str(d.name) ? startCall(next, d.callId, d.name, d.arguments, false) : next
    case 'tool/ptc-dispatch-start': return str(d.subCallId) && str(d.name) ? startCall(next, d.subCallId, d.name, d.arguments, true) : next
    case 'tool/result': return str(d.message?.toolCallId) ? finishCall(next, d.message.toolCallId) : next
    case 'tool/ptc-dispatch': return str(d.subCallId) ? finishCall(next, d.subCallId) : next
    case 'approval/asked': return str(d.id) ? { ...next, approvals: [...new Set([...next.approvals, d.id])] } : next
    case 'approval/decided': return str(d.id) ? { ...next, approvals: next.approvals.filter(id => id !== d.id) } : next
    default: return next
  }
}

export function efficiencySummary(state, now = Date.now()) {
  const current = advance(state, now)
  return {
    turn: current.turn, running: !current.ended, observed_wall_ms: Math.max(0, current.through - current.start),
    steps: current.steps, work_steps: current.workSteps, completed_output_tokens: current.outputTokens, largest_step_output_tokens: current.peakOutputTokens,
    tool_calls: current.toolCalls, failed_attempts: current.failedAttempts, retries: current.retries, transport_retries: current.transportRetries,
    time_ms: Object.fromEntries(exclusiveKeys.map(key => [key, Math.round(current.exclusive[key])])),
    intervals_ms: Object.fromEntries(timingKeys.map(key => [key, Math.round(current[key])])),
    waiting_for: [...new Set([...current.calls.map(call => call.kind), ...(current.approvals.length ? ['approval'] : []), ...(current.modelOpen ? ['model-phase'] : [])])],
    output_characters: { reasoning: current.reasoningChars, visible_text: current.textChars, tool_arguments: current.argumentChars },
    measurement: 'time_ms partitions observed wall time: each instant counts once, under approval, question, background, intentional wait, tool, model or other, in that priority. intervals_ms are overlapping per-category windows; do not add them. PTC wrappers are excluded from tool counts.',
    ...(current.faults ? { projection_faults: current.faults } : {}),
  }
}
