// Tests for the optional read-only turn timing projection (`workflow_status`).
import test from 'node:test'
import assert from 'node:assert/strict'
import { efficiencyProjection as projection, efficiencySummary, toolKind } from '../lib/efficiency.js'

function fold() {
  let state = projection.init({}, 0), seq = 0
  return { get state() { return state }, event(type, data, time) { state = projection.apply(state, { type, data, time, seq: seq++ }); return state } }
}

function call(f, id, name = 'read_file', args = { path: 'app.js' }, time = 200) {
  f.event('tool/call', { callId: id, name, arguments: JSON.stringify(args) }, time)
  f.event('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text: 'ok' }], isError: false } }, time + 1)
}

test('wait-only steps and PTC wrappers do not inflate working steps or tool counts', () => {
  const f = fold(); f.event('turn/start', { turn: 1 }, 100)
  for (let i = 0; i < 5; i++) {
    const time = 200 + i * 100
    f.event('step/start', { step: i + 1 }, time)
    f.event('assistant/message', {}, time + 1)
    f.event('tool/call', { callId: `root-${i}`, name: 'run_code', arguments: '{}' }, time + 2)
    f.event('tool/ptc-dispatch-start', { subCallId: String(i), name: 'wait_for_messages', arguments: {} }, time + 3)
    f.event('tool/ptc-dispatch', { subCallId: String(i), content: [], isError: false }, time + 90)
    f.event('tool/result', { message: { toolCallId: `root-${i}`, content: [], isError: false } }, time + 91)
    f.event('step/end', {}, time + 92)
  }
  assert.equal(f.state.steps, 5)
  assert.equal(f.state.workSteps, 0)
  assert.equal(f.state.toolCalls, 5)
  projection.stateSchema.parse(f.state)
})

test('parallel and nested intervals use wall-time unions and partition exclusive time_ms', () => {
  const f = fold()
  f.event('turn/start', { turn: 2 }, 100)
  f.event('step/start', { turn: 2, step: 1 }, 110)
  f.event('assistant/message', { usage: { outputTokens: 300 } }, 210)
  f.event('tool/call', { callId: 'root', name: 'run_code', arguments: '{}' }, 220)
  f.event('tool/call', { callId: 'parallel', name: 'bash', arguments: '{}' }, 220)
  f.event('tool/ptc-dispatch-start', { subCallId: 'nested', name: 'wait_for_messages', arguments: {} }, 230)
  f.event('approval/asked', { id: 'approval' }, 240)
  f.event('approval/decided', { id: 'approval' }, 280)
  f.event('tool/ptc-dispatch', { subCallId: 'nested', content: [], isError: false }, 330)
  f.event('tool/result', { message: { toolCallId: 'root', content: [], isError: false } }, 420)
  f.event('tool/result', { message: { toolCallId: 'parallel', content: [], isError: false } }, 520)
  f.event('turn/end', { turn: 2 }, 530)
  const summary = efficiencySummary(f.state, 9000)
  assert.equal(summary.observed_wall_ms, 430)
  assert.equal(summary.intervals_ms.modelPhaseMs, 100)
  assert.equal(summary.intervals_ms.toolWindowMs, 300)
  assert.equal(summary.intervals_ms.approvalWaitMs, 40)
  assert.equal(summary.intervals_ms.intentionalWaitMs, 100)
  assert.equal(summary.tool_calls, 2)
  assert.equal(Object.values(summary.time_ms).reduce((a, b) => a + b, 0), summary.observed_wall_ms)
})

test('forked history is ignored, unrelated events reuse state, active waits extend only the reported view', () => {
  const initial = projection.init({}, 10)
  assert.equal(projection.apply(initial, { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } }), initial)
  assert.equal(projection.apply(initial, { type: 'session/title', seq: 12, time: 100, data: {} }), initial)
  let state = projection.apply(initial, { type: 'turn/start', seq: 10, time: 100, data: { turn: 1 } })
  state = projection.apply(state, { type: 'tool/call', seq: 11, time: 200, data: { callId: 'wait', name: 'ask_user_question', arguments: '{}' } })
  assert.equal(efficiencySummary(state, 1200).intervals_ms.questionWaitMs, 1000)
  assert.equal(state.questionWaitMs, 0)
  projection.stateSchema.parse(state)
})

test('pure shell sleeps are classified as intentional waits without hiding shell commands', () => {
  assert.equal(toolKind('bash', '{"command":"sleep 20; echo waited"}'), 'intentional')
  assert.equal(toolKind('exec_command', '{"cmd":"/bin/sleep 0.5"}'), 'intentional')
  for (const command of ['node test.mjs; sleep 20', 'sleep 2; rm data', 'sleep 1; echo $(read_secret)', 'sleep 1 && node test.mjs']) {
    assert.equal(toolKind('bash', { command }), 'tool')
  }
  const f = fold(); f.event('turn/start', { turn: 1 }, 100)
  f.event('step/start', {}, 101)
  call(f, 'wait', 'list_agents', {}, 110)
  f.event('step/end', {}, 112)
  assert.equal(f.state.workSteps, 0)
  assert.equal(f.state.backgroundWaitMs, 1)
})

test('output character counts never store raw reasoning or tool argument bodies', () => {
  const f = fold(); f.event('turn/start', { turn: 1 }, 100)
  f.event('step/start', {}, 110)
  f.event('assistant/message', { usage: { outputTokens: 12000 }, message: { content: [
    { type: 'reasoning', text: 'r'.repeat(15000) },
    { type: 'tool-call', name: 'apply_patch', arguments: JSON.stringify({ patch: 'secret-patch-body' }) },
  ] } }, 200)
  const status = efficiencySummary(f.state, 200)
  assert.equal(status.output_characters.reasoning, 15000)
  assert(!JSON.stringify(f.state).includes('secret-patch-body'))
  assert(!JSON.stringify(f.state).includes('rrrrr'))
  projection.stateSchema.parse(f.state)
})

test('the projection is total: malformed events never throw and are counted as faults', () => {
  let state = projection.init({}, 0), seq = 0
  const shapes = [undefined, null, {}, { message: null }, { message: {} }, { content: 'x' }, 7, 'text',
    { get callId() { throw new Error('unreadable') } }]
  state = projection.apply(state, { type: 'turn/start', seq: seq++, time: 100, data: { turn: 1 } })
  for (const type of ['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'assistant/message', 'approval/asked', 'approval/decided', 'llm/retry', 'step/start', 'step/end']) {
    for (const data of shapes) state = projection.apply(state, { type, seq: seq++, time: 100 + seq, data })
  }
  projection.stateSchema.parse(state)
  assert(state.faults > 0, 'unexpected shapes are recorded')
  assert.equal(efficiencySummary(state, 1000).projection_faults, state.faults)
  state = projection.apply(state, { type: 'turn/end', seq: seq++, time: 2000, data: {} })
  assert.equal(state.ended, true, 'later valid events still apply')
})

test('time_ms partitions wall time exactly once with waits taking priority over tool time', () => {
  const f = fold()
  f.event('turn/start', { turn: 1 }, 0)
  f.event('step/start', {}, 0)
  f.event('assistant/message', { usage: { outputTokens: 10 } }, 100)
  f.event('tool/call', { callId: 'shell', name: 'bash', arguments: '{"command":"make"}' }, 100)
  f.event('tool/call', { callId: 'ask', name: 'ask_user_question', arguments: '{}' }, 150)
  f.event('approval/asked', { id: 'a' }, 160)
  f.event('approval/decided', { id: 'a' }, 200)
  f.event('tool/result', { message: { toolCallId: 'ask', content: [], isError: false } }, 260)
  f.event('tool/result', { message: { toolCallId: 'shell', content: [], isError: false } }, 300)
  f.event('step/end', {}, 300)
  f.event('turn/end', {}, 340)
  const summary = efficiencySummary(f.state, 9999)
  assert.deepEqual(summary.time_ms, { approval: 40, question: 70, background: 0, intentional: 0, tool: 90, model: 100, other: 40 })
  assert.equal(Object.values(summary.time_ms).reduce((a, b) => a + b, 0), summary.observed_wall_ms)
  assert.equal(summary.intervals_ms.toolWindowMs, 200, 'overlapping windows are still reported separately')
})
