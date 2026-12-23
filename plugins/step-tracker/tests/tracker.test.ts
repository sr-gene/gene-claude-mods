import { expect, mock, test } from 'claude-code/testing'
import type { Engine, Mounted } from 'claude-code/testing'
import type { ModelCompleteResult, On } from 'claude-code'

import type { Activity, Job, Step } from '../types'

const PLUGIN = 'step-tracker'

const PANE = {
  component: 'Pane' as const,
  requestId: 'steps',
  props: {
    title: 'Steps',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock' as const,
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
}

const BAND = {
  component: 'AbovePrompt' as const,
  props: {
    hasSurvey: false,
    isWorking: true,
    maxRows: 20,
    bodyColumns: 60,
    scroll: { offset: 0, bodyRows: 19 },
    view: {},
  },
}

const SURFACES = ['terminal', 'desktop'] as const

// Tools that exist in no build. Once the engine has laid its tool table a
// matcher's `tool` and `$.tool.call`'s input are that build's closed union, so
// these are matched by RegExp and called through `callAny`; at run time the
// engine accepts any name and the test's own hook is the tool.
const DEMO = 'mcp__demo__lookup'
const BLOCKED = 'mcp__demo__blocked'
const callAny = ($: Engine, input: { tool: string } & Record<string, unknown>) => $.tool.call(input as never)

/**
 * The world beneath the plugin: a clock, a status line that accepts text, and
 * a recorder of every state write so a test can read the step list back.
 */
function world(on: On) {
  const clock = mock.clock(on, { now: 1_000 })
  const status: Array<string | undefined> = []
  on('ui.status', (_$, e) => {
    status.push(e.text)
    return { value: undefined }
  })
  // The engine's own drawing, for a site the plugin passes on with next(e).
  on('ui.render', () => ({ type: 'engine', ref: 0 }))
  const state: Record<string, unknown> = {}
  on('state.set', (_$, e, next) => {
    state[String(e.key)] = e.value
    return next(e)
  })
  return {
    clock,
    status,
    ask: () => state.ask as string | null | undefined,
    askWhy: () => state.askWhy as string | null | undefined,
    steps: () => (state.steps ?? []) as Step[],
    activity: () => (state.activity ?? []) as Activity[],
    phase: () => state.phase as string | undefined,
    state,
    job: () => state.job as Job | null | undefined,
    history: () => (state.history ?? []) as Job[],
  }
}

function taskTools(on: On) {
  on('tool.call', { tool: 'TaskCreate' }, (_$, e) => ({
    result: { task: { id: `t-${e.subject}`, subject: e.subject } },
  }))
  on('tool.call', { tool: 'TaskUpdate' }, (_$, e) => ({
    result: { success: true, taskId: e.taskId, updatedFields: ['status'] },
  }))
  on('tool.call', { tool: 'TodoWrite' }, (_$, e) => ({ result: { oldTodos: [], newTodos: e.todos } }))
}

type PaneSurface = (typeof SURFACES)[number]

async function onEverySurface($: Engine, check: (ui: Mounted<PaneSurface, 'Pane'>) => Promise<void>) {
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...PANE })
    await check(ui)
    await ui.unmount()
  }
}

test('TaskCreate and TaskUpdate fill the step list and the pane shows every step', async ($, on) => {
  const w = world(on)
  taskTools(on)

  const titles = ['Read the failing test', 'Fix the guard', 'Run the suite', 'Write the summary', 'Commit']
  for (const subject of titles) {
    await $.tool.call({ tool: 'TaskCreate', subject, description: subject, activeForm: `${subject} (doing)` })
  }
  await $.tool.call({ tool: 'TaskUpdate', taskId: 't-Read the failing test', status: 'completed' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: 't-Fix the guard', status: 'in_progress' })

  expect(w.steps().map(s => s.status)).toEqual(['completed', 'in_progress', 'pending', 'pending', 'pending'])
  expect(w.steps()[1]?.activeForm).toBe('Fix the guard (doing)')
  expect(w.status.at(-1)).toBe('steps: 1/5 Fix the guard')

  await onEverySurface($, async ui => {
    expect(await ui.find({ type: 'Text', text: /1\/5 done/ })).toBeDefined()
    for (const title of titles) {
      expect(await ui.find({ type: 'Text', text: title })).toBeDefined()
    }
    expect(await ui.find({ type: 'Text', text: /Fix the guard \(doing\)/ })).toBeDefined()
  })
})

test('TaskUpdate with status deleted removes the step', async ($, on) => {
  const w = world(on)
  taskTools(on)

  await $.tool.call({ tool: 'TaskCreate', subject: 'Only step', description: 'x' })
  expect(w.steps()).toHaveLength(1)

  await $.tool.call({ tool: 'TaskUpdate', taskId: 't-Only step', status: 'deleted' })
  expect(w.steps()).toEqual([])
})

test('TodoWrite replaces the whole step list', async ($, on) => {
  const w = world(on)
  taskTools(on)

  await $.tool.call({
    tool: 'TodoWrite',
    todos: [
      { content: 'Plan', status: 'completed', activeForm: 'Planning' },
      { content: 'Build', status: 'in_progress', activeForm: 'Building' },
      { content: 'Verify', status: 'pending', activeForm: 'Verifying' },
    ],
  })

  expect(w.steps().map(s => s.title)).toEqual(['Plan', 'Build', 'Verify'])
  expect(w.steps()[1]).toMatchObject({ status: 'in_progress', activeForm: 'Building' })

  await onEverySurface($, async ui => {
    expect(await ui.find({ type: 'Text', text: /1\/3 done/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Building/ })).toBeDefined()
  })
})

test('an ordinary tool call appears under Now and dims when it finishes', async ($, on) => {
  const w = world(on)
  on('tool.call', { tool: /^mcp__demo__lookup$/ }, () => ({ result: { ok: true } }))

  await callAny($, { tool: DEMO, query: 'anything' })

  expect(w.activity()).toHaveLength(1)
  expect(w.activity()[0]).toMatchObject({ tool: 'mcp__demo__lookup', isDone: true, startedAt: 1_000 })

  await onEverySurface($, async ui => {
    const row = await ui.find({ type: 'Text', text: /demo:lookup/ })
    expect(row).toBeDefined()
    expect(row?.props.dimColor).toBe(true)
  })
})

test('a denied tool call is marked as an error', async ($, on) => {
  const w = world(on)
  on('tool.call', { tool: /^mcp__demo__blocked$/ }, () => ({ deny: 'not here' }))

  await callAny($, { tool: BLOCKED })

  expect(w.activity()[0]).toMatchObject({ tool: 'mcp__demo__blocked', isDone: true, isError: true })
})

test('task tool calls are not listed as activity', async ($, on) => {
  const w = world(on)
  taskTools(on)

  await $.tool.call({ tool: 'TaskCreate', subject: 'A step', description: 'x' })

  expect(w.activity()).toEqual([])
})

test('a new turn archives the previous job into history and starts the new job empty', async ($, on) => {
  const w = world(on)
  taskTools(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('tool.call', { tool: /^mcp__demo__lookup$/ }, () => ({ result: {} }))

  await $.tool.call({ tool: 'TaskCreate', subject: 'Open', description: 'x' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: 't-Open', status: 'in_progress' })
  await callAny($, { tool: DEMO })
  expect(w.activity()).toHaveLength(1)

  await $.turn.start({ text: 'again', turnId: 'turn-2' })
  expect(w.phase()).toBe('working')
  expect(w.activity()).toEqual([])
  expect(w.steps()).toEqual([])
  expect(w.job()).toMatchObject({ id: 'turn-2', prompt: 'again' })
  expect(w.history()).toHaveLength(1)
  expect(w.history()[0]?.steps.map(s => s.title)).toEqual(['Open'])

  await $.tool.call({ tool: 'TaskCreate', subject: 'Second', description: 'x' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: 't-Second', status: 'completed' })
  await $.turn.complete({ turnId: 'turn-2', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('yours')
  expect(w.steps().map(s => s.title)).toEqual(['Second'])

  await $.turn.start({ text: '  a much longer prompt   with spaces  ', turnId: 'turn-3' })
  expect(w.steps()).toEqual([])
  expect(w.job()?.prompt).toBe('a much longer prompt with spaces')
  expect(w.history().map(j => j.prompt)).toEqual(['', 'again'])
  expect(w.history()[1]?.steps[0]).toMatchObject({ title: 'Second', status: 'completed' })

  await $.turn.start({ text: 'nothing recorded last time', turnId: 'turn-4' })
  expect(w.history()).toHaveLength(2)
})

test('the band names the current job and the history pane lists previous ones', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  await $.turn.start({ text: 'first job', turnId: 'j1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Alpha' }, { title: 'Beta' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
  await $.turn.start({ text: 'second job', turnId: 'j2' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Gamma' }] })
  expect(w.history()).toHaveLength(1)

  for (const surface of SURFACES) {
    const band = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await band.find({ type: 'Text', text: /second job/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /Gamma/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /Alpha/ })).toBeUndefined()
    await band.unmount()

    const pane = await $.ui.mount({ plugin: PLUGIN, surface, ...PANE, requestId: 'steps-history' })
    expect(await pane.find({ type: 'Text', text: /first job/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /1\/2 done/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /Alpha/ })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /Gamma/ })).toBeUndefined()
    await pane.unmount()
  }
})

test('the pane draws an empty state before any step exists', async ($, on) => {
  world(on)
  await onEverySurface($, async ui => {
    expect(await ui.find({ type: 'Text', text: /No steps yet/ })).toBeDefined()
  })
})

test("the mod's own plan and step tools drive the list on any build", async ($, on) => {
  const w = world(on)

  const planned = await callAny($, {
    tool: 'mcp__step-tracker__plan',
    steps: [
      { title: 'Count files', activeForm: 'Counting files' },
      { title: 'Run tests', activeForm: 'Running tests' },
      { title: 'Summarise' },
    ],
  })
  expect(planned.deny).toBeUndefined()
  expect(w.steps().map(s => s.title)).toEqual(['Count files', 'Run tests', 'Summarise'])
  expect(w.steps().every(s => s.status === 'pending')).toBe(true)

  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  expect(w.status.at(-1)).toBe('steps: 0/3 Count files')

  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'in_progress' })
  expect(w.steps().map(s => s.status)).toEqual(['completed', 'in_progress', 'pending'])

  const bad = await callAny($, { tool: 'mcp__step-tracker__step', index: 9, status: 'completed' })
  expect(typeof bad.deny).toBe('string')

  expect(w.activity()).toEqual([])

  await onEverySurface($, async ui => {
    expect(await ui.find({ type: 'Text', text: /1\/3 done/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Running tests/ })).toBeDefined()
  })
})

test('a turn that ends with steps open says it is your turn, in the frame and the status line', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))

  await $.turn.start({ text: 'set it up', turnId: 'y1' })
  await callAny($, {
    tool: 'mcp__step-tracker__plan',
    steps: [{ title: 'Write config' }, { title: 'Log in', activeForm: 'Logging in' }, { title: 'Deploy' }],
  })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'in_progress' })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: /your turn/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Logging in/ })).toBeDefined()
    await ui.unmount()
  }

  await $.turn.complete({ turnId: 'y1', answer: 'run the login yourself', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('yours')
  expect(w.status.at(-1)).toBe('steps: 1/3 Log in · your turn')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isWorking: false } })
    expect(await ui.find({ type: 'Text', text: /· your turn/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Claude has stopped, 2 steps left open/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /⏸ 2\. Log in/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /waiting for you/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Logging in/ })).toBeUndefined()
    await ui.unmount()
  }

  await $.turn.start({ text: 'done, go on', turnId: 'y2' })
  expect(w.phase()).toBe('working')
  expect(w.status.at(-1)).not.toContain('your turn')
})

const usage = () => ({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })

test('your turn carries a short summary of what Claude asks, from a small model off the turn', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  const asked: Array<{ model: string; prompt: string }> = []
  on('model.complete', (_$, e) => {
    asked.push({ model: e.model, prompt: String(e.prompt) })
    return { value: { isAnswered: true, text: '"Run `gcloud auth login` and tell me."\n', usage: usage() } }
  })

  await $.turn.start({ text: 'deploy it', turnId: 'a1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Build' }, { title: 'Deploy' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'in_progress' })
  const answer = 'Built it. The deploy needs your login: run `gcloud auth login`, then tell me when it is done.'
  await $.turn.complete({ turnId: 'a1', answer, durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.ask()).toBeNull()

  await w.clock.settle()
  expect(asked).toHaveLength(1)
  expect(asked[0]?.model).toBe('haiku')
  expect(asked[0]?.prompt).toContain('gcloud auth login')
  expect(w.ask()).toBe('Run `gcloud auth login` and tell me')
  expect(w.status.at(-1)).toBe('steps: 0/2 Deploy · your turn · → Run `gcloud auth login` and tell me')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isWorking: false } })
    expect(await ui.find({ type: 'Text', text: /→ Run `gcloud auth login` and tell me/ })).toBeDefined()
    await ui.unmount()
  }

  await $.turn.start({ text: 'done', turnId: 'a2' })
  expect(w.ask()).toBeNull()
  expect(w.status.at(-1)).not.toContain('→')
})

test('a summary that says NONE shows nothing, a late one is dropped, and a failed one falls back to the last question', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  const replies: ModelCompleteResult[] = [
    { isAnswered: true, text: 'NONE', usage: usage() },
    { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage() },
  ]
  on('model.complete', () => ({ value: replies.shift() as ModelCompleteResult }))

  await $.turn.start({ text: 'fix it', turnId: 'n1' })
  await $.turn.complete({ turnId: 'n1', answer: 'Fixed and tested.', durationMs: 10, isAborted: false, reason: 'answer' })
  await w.clock.settle()
  expect(w.ask()).toBeNull()

  await $.turn.start({ text: 'next', turnId: 'n2' })
  const answer = 'Two ways to go.\n\nShould I **keep the old API** or remove it? Your call.'
  await $.turn.complete({ turnId: 'n2', answer, durationMs: 10, isAborted: false, reason: 'answer' })
  await w.clock.settle()
  expect(w.ask()).toBe('Should I keep the old API or remove it')

  // A summary whose turn is no longer the last is not kept.
  replies.push({ isAnswered: true, text: 'Pick one', usage: usage() })
  await $.turn.start({ text: 'again', turnId: 'n3' })
  await $.turn.complete({ turnId: 'n3', answer: 'Pick one?', durationMs: 10, isAborted: false, reason: 'answer' })
  await $.turn.start({ text: 'newer', turnId: 'n4' })
  await w.clock.settle()
  expect(w.ask()).toBeNull()
})

test('your turn says what to do and why, and an answer that asks nothing with steps open still says what is left', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  const replies: ModelCompleteResult[] = [
    { isAnswered: true, text: 'DO: Pick Postgres or SQLite for the store.\nWHY: The schema step cannot start until the database is chosen.', usage: usage() },
    { isAnswered: true, text: 'NONE', usage: usage() },
  ]
  on('model.complete', () => ({ value: replies.shift() as ModelCompleteResult }))

  await $.turn.start({ text: 'build the store', turnId: 'w1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Choose database' }, { title: 'Write schema' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  await $.turn.complete({ turnId: 'w1', answer: 'Postgres or SQLite?', durationMs: 10, isAborted: false, reason: 'answer' })
  await w.clock.settle()
  expect(w.ask()).toBe('Pick Postgres or SQLite for the store')
  expect(w.askWhy()).toBe('The schema step cannot start until the database is chosen')
  expect(w.status.at(-1)).toBe('steps: 0/2 Choose database · your turn · → Pick Postgres or SQLite for the store')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isWorking: false } })
    expect(await ui.find({ type: 'Text', text: /→ Pick Postgres or SQLite for the store/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /why: The schema step cannot start/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /waiting for you: Pick Postgres or SQLite/ })).toBeDefined()
    await ui.unmount()
  }

  await $.turn.start({ text: 'go on', turnId: 'w2' })
  expect(w.askWhy()).toBeNull()
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Write schema' }, { title: 'Migrate' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  await $.turn.complete({ turnId: 'w2', answer: 'Schema written.', durationMs: 10, isAborted: false, reason: 'answer' })
  await w.clock.settle()
  expect(w.ask()).toBe("Read Claude's reply, then say how to go on")
  expect(w.askWhy()).toBe('2 steps are still open and the reply asked nothing specific')
})

test('a question Claude puts through AskUserQuestion is shown with its choices while it waits', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  let during: { ask?: string | null; why?: string | null; status?: string } = {}
  on('tool.call', { tool: /^AskUserQuestion$/ }, () => {
    during = { ask: w.ask(), why: w.askWhy(), status: w.status.at(-1) }
    return { result: 'Postgres' }
  })
  on('tool.call', { tool: /^ExitPlanMode$/ }, () => {
    during = { ask: w.ask(), why: w.askWhy() }
    return { result: 'approved' }
  })

  await $.turn.start({ text: 'ask me', turnId: 'k1' })
  await callAny($, {
    tool: 'AskUserQuestion',
    questions: [
      { question: 'Which database should the store use?', header: 'Database', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
      { question: 'Add migrations?', header: 'Migrations', options: [{ label: 'Yes' }, { label: 'No' }] },
    ],
  })
  expect(during.ask).toBe('Answer: Which database should the store use? (+1 more)')
  expect(during.why).toBe('Claude is paused until you pick: Postgres / SQLite')
  expect(during.status).toContain('→ Answer: Which database should the store use?')
  expect(w.ask()).toBeNull()
  expect(w.askWhy()).toBeNull()

  await callAny($, { tool: 'ExitPlanMode', plan: 'do it' })
  expect(during.ask).toBe("Approve or reject Claude's plan")
  expect(during.why).toBe('Claude changes nothing until you approve it')
})

test("an interrupted turn and an AskUserQuestion call are the person's move too", async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  let during: string | undefined
  on('tool.call', { tool: /^AskUserQuestion$/ }, () => {
    during = w.phase()
    return { result: 'yes' }
  })

  await $.turn.start({ text: 'ask me', turnId: 'q1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Ask' }, { title: 'Act' }] })
  await callAny($, { tool: 'AskUserQuestion', questions: [] })
  expect(during).toBe('waiting')
  expect(w.phase()).toBe('working')

  await $.turn.complete({ turnId: 'q1', answer: '', durationMs: 10, isAborted: true, reason: 'aborted' })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isWorking: false } })
    expect(await ui.find({ type: 'Text', text: /your turn · interrupted/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /→ Send a prompt to continue or redirect/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /why: the turn was interrupted with 2 steps unfinished/ })).toBeDefined()
    await ui.unmount()
  }
})

test('a subagent starting or ending mid-job keeps the job, its steps and its phase', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))

  await $.turn.start({ text: 'build it', turnId: 'm1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Explore' }, { title: 'Build' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })

  await $.turn.start({ text: 'search the code', turnId: 'a1', agentId: 'agent-1' })
  expect(w.steps().map(s => s.title)).toEqual(['Explore', 'Build'])
  expect(w.job()).toMatchObject({ id: 'm1', prompt: 'build it' })
  expect(w.history()).toEqual([])

  await $.turn.complete({ turnId: 'a1', agentId: 'agent-1', answer: 'found it', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).not.toBe('yours')
  expect(w.steps()).toHaveLength(2)
})

test('the band above the prompt shows the steps, and stays empty while idle with none', async ($, on) => {
  const w = world(on)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: /Steps/ })).toBeUndefined()
    await ui.unmount()
  }

  await callAny($, {
    tool: 'mcp__step-tracker__plan',
    steps: [{ title: 'First', activeForm: 'Doing first' }, { title: 'Second' }],
  })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'in_progress' })
  expect(w.steps()).toHaveLength(2)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: /0\/2 done/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1\. First/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /2\. Second/ })).toBeDefined()
    await ui.unmount()
  }

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, hasSurvey: true } })
    expect(await ui.find({ type: 'Text', text: /Steps/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('a new prompt heads the band at once with an empty list; the old steps are reached with the arrows alone', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))

  await $.turn.start({ text: 'build it', turnId: 'b1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Alpha' }, { title: 'Beta' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'completed' })
  await $.turn.complete({ turnId: 'b1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  await $.turn.start({ text: 'is this intentional?', turnId: 'b2' })
  await $.turn.complete({ turnId: 'b2', answer: 'yes', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.steps()).toEqual([])

  for (const surface of SURFACES) {
    const band = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isWorking: false } })
    expect(await band.find({ type: 'Text', text: /^Steps$/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /· is this intentional\?/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /No steps recorded for this job yet/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /last job/ })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: /Alpha/ })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: /2\/2 done/ })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: /2\/2/ })).toBeDefined()
    await band.press({ key: 'older' })
    expect(await band.find({ type: 'Text', text: /Job 1\/2/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /Alpha/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /2\/2 done/ })).toBeDefined()
    await band.press({ key: 'newer' })
    await band.unmount()
  }

  await $.turn.start({ text: 'next build', turnId: 'b3' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Gamma' }] })
  for (const surface of SURFACES) {
    const band = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await band.find({ type: 'Text', text: /No steps recorded/ })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: /Alpha/ })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: /Gamma/ })).toBeDefined()
    await band.unmount()
  }
})

test('every submitted prompt carries the step-tracker reminder beside it, unseen by the person', async ($, on) => {
  world(on)
  // The engine beneath: the prompt enters with whatever context arrived.
  on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))

  const entered = await $.prompt.submit({ text: 'fix the build', wait: false, origin: { kind: 'composer' } })

  expect(entered.drop).toBeUndefined()
  expect(entered.text).toBe('fix the build')
  expect(entered.context).toHaveLength(1)
  expect(entered.context?.[0]).toMatch(/mcp__step-tracker__plan/)
})

test("a job's second tool call with no plan carries a reminder after its result; a planned job and a subagent get none", async ($, on) => {
  const w = world(on)
  on('tool.call', { tool: /^mcp__demo__lookup$/ }, () => ({ result: { ok: true } }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  await $.turn.start({ text: 'do a thing', turnId: 'r1' })
  const first = await callAny($, { tool: DEMO, query: 'one' })
  expect(first.context).toBeUndefined()
  const second = await callAny($, { tool: DEMO, query: 'two' })
  expect(second.deny).toBeUndefined()
  expect(second.context).toHaveLength(1)
  expect(second.context?.[0]).toMatch(/mcp__step-tracker__plan/)
  const third = await callAny($, { tool: DEMO, query: 'three' })
  expect(third.context).toBeUndefined()
  expect(w.activity()).toHaveLength(3)

  // A subagent's calls neither count nor get reminded.
  await $.turn.start({ text: 'delegated', turnId: 'r2' })
  const sub1 = await callAny($, { tool: DEMO, query: 'a', agentId: 'agent-1' })
  const sub2 = await callAny($, { tool: DEMO, query: 'b', agentId: 'agent-1' })
  expect(sub1.context).toBeUndefined()
  expect(sub2.context).toBeUndefined()
  const main1 = await callAny($, { tool: DEMO, query: 'c' })
  expect(main1.context).toBeUndefined()
  const main2 = await callAny($, { tool: DEMO, query: 'd' })
  expect(main2.context).toHaveLength(1)

  // A job that planned first is left alone.
  await $.turn.start({ text: 'planned', turnId: 'r3' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Alpha' }, { title: 'Beta' }] })
  await callAny($, { tool: DEMO, query: 'e' })
  const planned = await callAny($, { tool: DEMO, query: 'f' })
  expect(planned.context).toBeUndefined()
})

test('the header shows an excerpt of the prompt, and a press on [more] shows the whole prompt', async ($, on) => {
  world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  const long =
    'please refactor the authentication module so that every token check goes through one guard, then run the suite and push'
  await $.turn.start({ text: long, turnId: 'p1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Refactor' }, { title: 'Push' }] })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: /please refactor the authentication module.*…$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /then run the suite and push/ })).toBeUndefined()
    expect(await ui.find({ type: 'Button', text: /more/ })).toBeDefined()

    await ui.press({ key: 'prompt' })
    expect(await ui.find({ type: 'Text', text: /then run the suite and push$/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', text: /less/ })).toBeDefined()

    await ui.press({ key: 'prompt' })
    expect(await ui.find({ type: 'Text', text: /then run the suite and push/ })).toBeUndefined()
    expect(await ui.find({ type: 'Button', text: /more/ })).toBeDefined()
    await ui.unmount()
  }
})

test('the arrows in the header page back through previous jobs and forward to the live one', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))

  const run = async (turnId: string, text: string, title: string) => {
    await $.turn.start({ text, turnId })
    await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title }] })
    await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
    await $.turn.complete({ turnId, answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' })
  }
  await run('h1', 'first prompt', 'Alpha')
  await run('h2', 'second prompt', 'Beta')
  await $.turn.start({ text: 'third prompt', turnId: 'h3' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Gamma' }] })
  expect(w.history()).toHaveLength(2)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: /^Steps$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Gamma/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /3\/3/ })).toBeDefined()

    await ui.press({ key: 'older' })
    expect(await ui.find({ type: 'Text', text: /Job 2\/3/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Beta/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /second prompt/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /now: third prompt · 0\/1 done/ })).toBeDefined()

    await ui.press({ key: 'older' })
    expect(await ui.find({ type: 'Text', text: /Job 1\/3/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Alpha/ })).toBeDefined()

    await ui.press({ key: 'older' })
    expect(await ui.find({ type: 'Text', text: /Job 1\/3/ })).toBeDefined()

    await ui.press({ key: 'newer' })
    expect(await ui.find({ type: 'Text', text: /Job 2\/3/ })).toBeDefined()
    await ui.press({ key: 'newer' })
    expect(await ui.find({ type: 'Text', text: /^Steps$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Gamma/ })).toBeDefined()
    await ui.unmount()
  }

  // A new prompt returns the band to the live job.
  await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...BAND }).then(async ui => {
    await ui.press({ key: 'older' })
    await ui.unmount()
  })
  await $.turn.start({ text: 'fourth prompt', turnId: 'h4' })
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: /^Steps$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /· fourth prompt/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /No steps recorded for this job yet/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Gamma/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /4\/4/ })).toBeDefined()
  await ui.press({ key: 'older' })
  expect(await ui.find({ type: 'Text', text: /Job 3\/4/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /now: fourth prompt · no steps recorded yet/ })).toBeDefined()
  await ui.press({ key: 'newer' })
  expect(await ui.find({ type: 'Text', text: /^Steps$/ })).toBeDefined()
  await ui.unmount()
})

test('a short prompt that fits the header row gets no [more] button', async ($, on) => {
  world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  await $.turn.start({ text: 'fix it', turnId: 's1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Fix' }] })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: /· fix it/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', text: /more/ })).toBeUndefined()
    await ui.unmount()

    // The same prompt in a body too narrow for the row brings the button back.
    const narrow = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, bodyColumns: 20 } })
    expect(await narrow.find({ type: 'Button', text: /more/ })).toBeDefined()
    await narrow.unmount()
  }
})

test('a turn that ends with background work still running is not your turn: the Stop hook lists it', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  const running = [{ id: 'bg1', type: 'shell', status: 'running', description: 'Generate take A', command: 'python gen-one.py' }]

  await $.turn.start({ text: 'make the clip', turnId: 'bg-1' })
  await callAny($, {
    tool: 'mcp__step-tracker__plan',
    steps: [{ title: 'Generate', activeForm: 'Generating the clip' }, { title: 'Cut stills' }],
  })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })

  // Stop before turn.complete: the turn ends waiting on the job, not on the person.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: running })
  await $.turn.complete({ turnId: 'bg-1', answer: 'generating in the background', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('background')
  expect(w.status.at(-1)).toBe('steps: 0/2 Generate · waiting on background work')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isWorking: false } })
    expect(await ui.find({ type: 'Text', text: /your turn/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /· waiting on jobs/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1 job running, Claude continues when it finishes/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /⏳ shell: Generate take A/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /▶ 1\. Generate/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /waiting on background work · Generating the clip/ })).toBeDefined()
    await ui.unmount()
  }

  // The job's notification wakes Claude: a new turn, nothing pending.
  await $.turn.start({ text: '', turnId: 'bg-2' })
  expect(w.phase()).toBe('working')

  // turn.complete before Stop: the same phase once the Stop hook has listed the job.
  await $.turn.complete({ turnId: 'bg-2', answer: 'one more take', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('yours')
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [...running, { id: 'bg2', type: 'subagent', status: 'running', description: 'review it', agent_type: 'Explore' }] })
  expect(w.phase()).toBe('background')
  expect(w.status.at(-1)).toBe('steps: waiting on background work')

  // Nothing left in flight: the move is the person's after all. A running artifact watch ("monitor") is not work in flight.
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [
    { id: 'bg1', type: 'shell', status: 'completed', description: 'Generate take A' },
    { id: 'mon1', type: 'monitor', status: 'running', description: 'live updates for artifact https://claude.ai/artifact/x (auto-armed on publish)' },
  ] })
  expect(w.phase()).toBe('yours')

  // An interrupted turn is the person's move whatever runs in the background.
  await $.turn.start({ text: 'again', turnId: 'bg-3' })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: running })
  await $.turn.complete({ turnId: 'bg-3', answer: '', durationMs: 10, isAborted: true, reason: 'aborted' })
  expect(w.phase()).toBe('yours')
})

test('starting a later step marks the step started before it completed', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  await $.turn.start({ text: 'do three things', turnId: 'c1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  const ran = await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'in_progress' })
  expect(w.steps().map(s => s.status)).toEqual(['completed', 'in_progress', 'pending'])
  expect(String((ran as { result?: unknown }).result)).toContain('Marked completed, as a later step started: One')
})

test('a tool call while the plan has open steps and none in progress is refused until one is started', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('tool.call', { tool: /^mcp__demo__lookup$/ }, () => ({ result: 'found' }))
  on('tool.call', { tool: /^ToolSearch$/ }, () => ({ result: 'loaded' }))

  await $.turn.start({ text: 'look it up', turnId: 'g1' })
  // No plan yet: nothing to guard.
  expect((await callAny($, { tool: DEMO, query: 'a' })).deny).toBeUndefined()

  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Look up' }, { title: 'Report' }] })
  const refused = await callAny($, { tool: DEMO, query: 'b' })
  expect(refused.deny).toContain('none is in progress')
  expect(refused.deny).toContain('mcp__step-tracker__step')
  expect(refused.deny).toContain('1. Look up; 2. Report')
  // Loading a tool and a subagent's calls pass.
  expect((await callAny($, { tool: 'ToolSearch', query: 'select:x' })).deny).toBeUndefined()
  expect((await callAny($, { tool: DEMO, query: 'c', agentId: 'sub-1' })).deny).toBeUndefined()

  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  expect((await callAny($, { tool: DEMO, query: 'd' })).deny).toBeUndefined()

  // Every step done: nothing to guard.
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'completed' })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
  expect((await callAny($, { tool: DEMO, query: 'e' })).deny).toBeUndefined()
  expect(w.steps().every(s => s.status === 'completed')).toBe(true)
})

test('ending a turn with steps open sends Claude back once to close them; the held answer feeds the summary', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  const asked: string[] = []
  on('model.complete', (_$, e) => {
    asked.push(String(e.prompt))
    return { value: { isAnswered: true, text: 'Check the build', usage: usage() } }
  })

  await $.turn.start({ text: 'build it', turnId: 's1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Build' }, { title: 'Report' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })

  const first = await $.classic.Stop({ stop_hook_active: false, background_tasks: [], last_assistant_message: 'Built. Please check the build.' })
  expect(first.block).toContain('<step-tracker-open-steps>')
  expect(first.block).toContain('1. Build (in_progress); 2. Report (pending)')
  expect(w.phase()).toBe('working')

  // The re-prompt, should it arrive as a turn, keeps the job.
  await $.turn.start({ text: String(first.block), turnId: 's1' })
  expect(w.steps()).toHaveLength(2)

  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
  // The second stop of the same job is let through, whatever stays open.
  const second = await $.classic.Stop({ stop_hook_active: true, background_tasks: [] })
  expect(second.block).toBeUndefined()
  await $.turn.complete({ turnId: 's1', answer: 'Marked.', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('yours')
  await w.clock.settle()
  expect(asked[0]).toContain('Please check the build.')
  expect(w.ask()).toBe('Check the build')

  // Background work in flight, or every step done: no block.
  await $.turn.start({ text: 'again', turnId: 's2' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Wait' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  const running = [{ id: 'bg1', type: 'shell', status: 'running', description: 'build' }]
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: running })).block).toBeUndefined()
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'completed' })
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })).block).toBeUndefined()
})

test('while it waits on jobs, an orange box beside the steps shows each job with its time and progress', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  mock.env(on, { TEMP: 'C:/Temp/' })
  const reads: string[] = []
  on('fs.read', (_$, e) => {
    reads.push(e.path)
    return { value: 'loading\nframe 100/300\rframe 120/300 (40%)\r\n' }
  })
  on('tool.call', { tool: /^Bash$/ }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bgr1' } }))
  on('tool.call', { tool: /^Agent$/ }, () => ({ result: { status: 'async_launched', agentId: 'ag1', description: 'review it', prompt: 'x', outputFile: 'o' } }))
  on('tool.call', { tool: /^Read$/ }, () => ({ result: 'text' }))
  on('agent.list', () => ({ value: [] }))

  await $.turn.start({ text: 'render the clip', turnId: 'r1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Render', activeForm: 'Rendering' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  await callAny($, { tool: 'Bash', command: 'blender -b clip.blend -a', description: 'Render the clip', run_in_background: true })
  await callAny($, { tool: 'Agent', description: 'review it', prompt: 'x', run_in_background: true })
  await callAny($, { tool: 'Read', file_path: 'notes.md', agentId: 'ag1' })
  expect(w.state.launches).toEqual([
    { id: 'bgr1', description: 'Render the clip', startedAt: 1_000 },
    { id: 'ag1', agentId: 'ag1', description: 'review it', startedAt: 1_000 },
  ])

  await w.clock.set(5_000)
  await $.classic.Stop({
    stop_hook_active: false,
    cwd: 'D:\\work\\my-app',
    session_id: 'sess-1',
    background_tasks: [
      { id: 'bgr1', type: 'shell', status: 'running', description: 'Render the clip', command: 'blender' },
      { id: 'ag1', type: 'subagent', status: 'running', description: 'review it', agent_type: 'Explore' },
    ],
  })
  await $.turn.complete({ turnId: 'r1', answer: 'rendering', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('background')
  // The engine hands the path on in the platform's own separators.
  expect(reads.map(p => p.replace(/\\/g, '/'))).toContain('C:/Temp/claude/D--work-my-app/sess-1/tasks/bgr1.output')

  for (const surface of SURFACES) {
    const wide = { ...BAND.props, isWorking: false, bodyColumns: 120 }
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: wide })
    expect(await ui.find({ type: 'Text', text: /Background jobs/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /2 running/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /⏳ shell: Render the clip/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /· 4s/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /frame 120\/300 \(40%\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /· Read notes\.md/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /▶ 1\. Render/ })).toBeDefined()
    await ui.unmount()
  }

  // A tick moves the time on while it waits (the session's timer ticks the same
  // way; it is armed in session.start, which this test does not run).
  await w.clock.set(7_000)
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [
    { id: 'bgr1', type: 'shell', status: 'running', description: 'Render the clip' },
  ] })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isWorking: false } })
    expect(await ui.find({ type: 'Text', text: /· 6s/ })).toBeDefined()
    await ui.unmount()
  }

  // Woken by the job: a new turn, no box.
  await $.turn.start({ text: '', turnId: 'r2' })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND })
    expect(await ui.find({ type: 'Text', text: /Background jobs/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('a server left running in the background is not a job: the turn is yours', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  mock.env(on, { TEMP: 'C:/Temp' })
  on('fs.read', (_$, e) =>
    e.path.includes('srv2') ? { value: 'Starting...\nApp listening on http://localhost:8080\n' } : { value: 'frame 3/10' },
  )
  const stop = (tasks: Array<Record<string, string>>) =>
    $.classic.Stop({ stop_hook_active: false, cwd: 'D:\\app', session_id: 's', background_tasks: tasks as never })
  const done = (turnId: string) => $.turn.complete({ turnId, answer: 'up', durationMs: 1, isAborted: false, reason: 'answer' })

  // Known by its command.
  await $.turn.start({ text: 'run the app', turnId: 'v1' })
  await stop([{ id: 'srv1', type: 'shell', status: 'running', description: 'Start dev server', command: 'npm run dev' }])
  await done('v1')
  expect(w.phase()).toBe('yours')

  // A studio whose output goes to a log file, known by its command or its description.
  await $.turn.start({ text: 'open the studio', turnId: 'v1b' })
  await stop([
    { id: 'st1', type: 'shell', status: 'running', description: 'Start the Remotion studio', command: 'npm run studio' },
    { id: 'st2', type: 'shell', status: 'running', description: 'Start the test studio on port 3001', command: 'npm run studio -- --port=3001 --no-open > /d/work/studio3001.log 2>&1' },
    { id: 'st3', type: 'shell', status: 'running', description: "Restart Gene's studio on port 3000", command: 'node tools/up.mjs > studio.log 2>&1' },
  ])
  await done('v1b')
  expect(w.phase()).toBe('yours')

  // A quiet script named server, whose description never says server.
  await $.turn.start({ text: 'open the board', turnId: 'v1c' })
  await stop([
    { id: 'py1', type: 'shell', status: 'running', description: 'Start the updated review board', command: 'python studio/server.py' },
    { id: 'py2', type: 'shell', status: 'running', description: 'Open the board', command: 'cd app && python -u "studio/server.py" > board.log 2>&1' },
    { id: 'js1', type: 'shell', status: 'running', description: 'Open the page', command: 'node server.mjs' },
  ])
  await done('v1c')
  expect(w.phase()).toBe('yours')
  expect(w.state.pending).toEqual([])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...BAND, props: { ...BAND.props, isCollapsed: false, isWorking: false, bodyColumns: 120 } })
    expect(await ui.find({ type: 'Text', text: /· your turn/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /3 running/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /● server: Start the updated review board/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /waiting on jobs/ })).toBeUndefined()
  }

  // Work on a file named server ends by itself, so it is still a job.
  await $.turn.start({ text: 'check the file', turnId: 'v1d' })
  await stop([
    { id: 'chk1', type: 'shell', status: 'running', description: 'Check the syntax', command: 'python -m py_compile studio/server.py' },
    { id: 'chk2', type: 'shell', status: 'running', description: 'Test the board', command: 'python scripts/test_server.py' },
  ])
  await done('v1d')
  expect(w.phase()).toBe('background')

  // Known by what it printed.
  await $.turn.start({ text: 'run the api', turnId: 'v2' })
  await stop([{ id: 'srv2', type: 'shell', status: 'running', description: 'Run it', command: 'node app.js' }])
  await done('v2')
  expect(w.phase()).toBe('yours')
  expect(w.state.openServers).toEqual([{ id: 'srv2', type: 'shell', description: 'Run it' }])

  // A real job beside a server is still waited on, and the box lists both.
  await $.turn.start({ text: 'render with the server up', turnId: 'v3' })
  await stop([
    { id: 'srv1', type: 'shell', status: 'running', description: 'Start dev server', command: 'npm run dev' },
    { id: 'job1', type: 'shell', status: 'running', description: 'Render', command: 'blender -b x.blend -a' },
  ])
  await done('v3')
  expect(w.phase()).toBe('background')
  expect(w.state.pending).toEqual([{ id: 'job1', type: 'shell', description: 'Render' }])
  expect(w.state.openServers).toEqual([{ id: 'srv1', type: 'shell', description: 'Start dev server' }])

  // A server that was stopped leaves the box.
  await $.turn.start({ text: 'stop it', turnId: 'v4' })
  await stop([])
  await done('v4')
  expect(w.state.openServers).toEqual([])
})

test("a background job's notice continues the job that launched it: the last step can be closed", async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
  on('tool.call', { tool: /^Bash$/ }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bgr9' } }))

  await $.prompt.submit({ text: 'render it', wait: false, origin: { kind: 'composer' } })
  await $.turn.start({ text: 'render it', turnId: 'w1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Prepare' }, { title: 'Render' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'in_progress' })
  await callAny($, { tool: 'Bash', command: 'render', description: 'Render', run_in_background: true })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'bgr9', type: 'shell', status: 'running', description: 'Render' }] })
  await $.turn.complete({ turnId: 'w1', answer: 'rendering', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('background')

  // The render's notice starts a turn of its own: same job, same steps, a reminder to close the step.
  const notice = await $.prompt.submit({ text: '<task-notification>done</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  expect(notice.context?.join('\n')).toContain('This is a background job finishing')
  expect(notice.context?.join('\n')).not.toContain('make your FIRST tool call')
  await $.turn.start({ text: '<task-notification>done</task-notification>', turnId: 'w2' })
  expect(w.phase()).toBe('working')
  expect(w.history()).toHaveLength(0)
  expect(w.job()?.prompt).toBe('render it')
  expect(w.steps().map(s => s.status)).toEqual(['completed', 'in_progress'])

  const closed = await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'completed' })
  expect(closed.deny).toBeUndefined()
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  await $.turn.complete({ turnId: 'w2', answer: 'Render finished.', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('yours')
  expect(w.status.at(-1)).toBe('steps: 2/2 · your turn')

  // A notice delivered into a running turn starts none and leaves the next prompt a new job.
  await $.prompt.submit({ text: 'next thing', wait: false, origin: { kind: 'composer' } })
  await $.turn.start({ text: 'next thing', turnId: 'w3' })
  await $.prompt.submit({ text: '<task-notification>x</task-notification>', wait: false, turnId: 'w3', origin: { kind: 'task-notification' } })
  await $.prompt.submit({ text: 'and another', wait: false, origin: { kind: 'composer' } })
  await $.turn.start({ text: 'and another', turnId: 'w4' })
  expect(w.job()?.prompt).toBe('and another')
  expect(w.history().map(j => j.prompt)).toEqual(['render it'])
})

test('a prompt sent while the panel waits on jobs continues the job; a re-recorded plan keeps its statuses', async ($, on) => {
  const w = world(on)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
  on('tool.call', { tool: /^Bash$/ }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bgr7' } }))
  const running = [{ id: 'bgr7', type: 'shell', status: 'running', description: 'Render' }]

  await $.prompt.submit({ text: 'render it', wait: false, origin: { kind: 'composer' } })
  await $.turn.start({ text: 'render it', turnId: 'p1' })
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Prepare' }, { title: 'Render' }] })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 1, status: 'in_progress' })
  await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'in_progress' })
  await callAny($, { tool: 'Bash', command: 'render', description: 'Render', run_in_background: true })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: running })
  await $.turn.complete({ turnId: 'p1', answer: 'rendering', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('background')

  // The person writes while the render runs: same job, and a reminder to keep the list.
  const sent = await $.prompt.submit({ text: 'also write a summary', wait: false, origin: { kind: 'composer' } })
  expect(sent.context?.join('\n')).toContain('this prompt continues that job')
  await $.turn.start({ text: 'also write a summary', turnId: 'p2' })
  expect(w.history()).toHaveLength(0)
  expect(w.job()?.prompt).toBe('render it')

  // Claude extends the plan: the steps it repeats keep their status.
  await callAny($, { tool: 'mcp__step-tracker__plan', steps: [{ title: 'Prepare' }, { title: 'Render' }, { title: 'Summary' }] })
  expect(w.steps().map(s => s.status)).toEqual(['completed', 'in_progress', 'pending'])
  await $.classic.Stop({ stop_hook_active: false, background_tasks: running })
  await $.turn.complete({ turnId: 'p2', answer: 'will do once it renders', durationMs: 10, isAborted: false, reason: 'answer' })
  expect(w.phase()).toBe('background')

  // The render's notice: still the same job, and Render can be closed.
  await $.prompt.submit({ text: '<task-notification>done</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await $.turn.start({ text: '<task-notification>done</task-notification>', turnId: 'p3' })
  expect((await callAny($, { tool: 'mcp__step-tracker__step', index: 2, status: 'completed' })).deny).toBeUndefined()
  expect(w.job()?.prompt).toBe('render it')
  expect(w.history()).toHaveLength(0)
})
