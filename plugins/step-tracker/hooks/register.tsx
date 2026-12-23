import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register, RenderSurface } from 'claude-code'

import type { Activity, AgentRun, EndReason, Job, Launch, PendingTask, Phase, Step } from '../types'

const PANE = 'steps'
const HISTORY_PANE = 'steps-history'
const KEEP_HISTORY = 30
const PROMPT_EXCERPT = 72
const FULL_PROMPT_MAX = 2_000
const KEEP_ACTIVITY = 40
const SHOW_ACTIVITY = 5

const steps = atom({ plugin: 'step-tracker', key: 'steps' } as const, [])
const activity = atom({ plugin: 'step-tracker', key: 'activity' } as const, [])
const agents = atom({ plugin: 'step-tracker', key: 'agents' } as const, [])
const phase = atom({ plugin: 'step-tracker', key: 'phase' } as const, 'idle')
const endReason = atom({ plugin: 'step-tracker', key: 'endReason' } as const, null as EndReason | null)
const pending = atom({ plugin: 'step-tracker', key: 'pending' } as const, [] as PendingTask[])
const openServers = atom({ plugin: 'step-tracker', key: 'openServers' } as const, [] as PendingTask[])
const ask = atom({ plugin: 'step-tracker', key: 'ask' } as const, null as string | null)
const askWhy = atom({ plugin: 'step-tracker', key: 'askWhy' } as const, null as string | null)
const heldAnswer = atom({ plugin: 'step-tracker', key: 'heldAnswer' } as const, null as string | null)
const isWake = atom({ plugin: 'step-tracker', key: 'isWake' } as const, false)
const launches = atom({ plugin: 'step-tracker', key: 'launches' } as const, [] as Launch[])
const jobTails = atom({ plugin: 'step-tracker', key: 'jobTails' } as const, {} as Record<string, string>)
const jobClock = atom({ plugin: 'step-tracker', key: 'jobClock' } as const, 0)
const taskRoot = atom({ plugin: 'step-tracker', key: 'taskRoot' } as const, null as string | null)
const isBandHidden = atom({ plugin: 'step-tracker', key: 'isBandHidden' } as const, false)
const isPromptExpanded = atom({ plugin: 'step-tracker', key: 'isPromptExpanded' } as const, false)
const viewIndex = atom({ plugin: 'step-tracker', key: 'viewIndex' } as const, null)

/** Pages the band through history: null is the live job, an index a history job. */
async function pageHistory($: EngineInterface, dir: 'older' | 'newer'): Promise<void> {
  const jobs = await read($, history)
  await update($, viewIndex, v => {
    if (dir === 'older') {
      const from = v === null ? jobs.length : v
      return from - 1 < 0 ? v : from - 1
    }
    if (v === null) return null
    return v + 1 >= jobs.length ? null : v + 1
  })
}
const job = atom({ plugin: 'step-tracker', key: 'job' } as const, null)
const history = atom({ plugin: 'step-tracker', key: 'history' } as const, [])

function excerpt(text: string): string {
  const line = text.trim().replace(/\s+/g, ' ')
  return line.length > PROMPT_EXCERPT ? `${line.slice(0, PROMPT_EXCERPT - 1)}…` : line
}

/** The mod's own tools, as the model calls them. Matched by RegExp: the
 * engine lays its tool-name union before these are registered. */
const PLAN_TOOL = 'mcp__step-tracker__plan'
const STEP_TOOL = 'mcp__step-tracker__step'
const PLAN_MATCH = /^mcp__step-tracker__plan$/
const STEP_MATCH = /^mcp__step-tracker__step$/

/** Tools that wait on the person while they run: their call is the person's move. */
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

/** Tools the "no step in progress" guard lets through: loading a step tool, or asking the person. */
const UNGUARDED = new Set(['ToolSearch', ...ASK_TOOLS])

/** The tool that updates a list, by where its steps came from. */
function stepToolOf(list: Step[]): string {
  const id = list[0]?.id ?? ''
  return id.startsWith('plan-') ? STEP_TOOL : id.startsWith('todo-') ? 'TodoWrite' : 'TaskUpdate'
}

/** Why a main-loop tool call is refused while the plan has open steps and none in progress. */
function noStepText(list: Step[]): string {
  const open = list.map((s, i) => ({ s, n: i + 1 })).filter(({ s }) => s.status !== 'completed')
  return [
    `step-tracker: the plan has ${open.length} open step(s) and none is in progress, so the user cannot see what this call is for.`,
    `Call ${stepToolOf(list)} to mark the step this call belongs to in_progress (and finished ones completed), then retry.`,
    `If the plan no longer fits, record the new one first. Open steps: ${open.map(({ s, n }) => `${n}. ${s.title}`).join('; ')}`,
  ].join(' ')
}

/** What the Stop check hands Claude when it ends a turn with steps still open. */
const STOP_MARK = '<step-tracker-open-steps>'
function openStepsText(list: Step[]): string {
  const open = list.map((s, i) => ({ s, n: i + 1 })).filter(({ s }) => s.status !== 'completed')
  return [
    STOP_MARK,
    `You are ending your turn with ${open.length} step(s) not marked completed: ${open.map(({ s, n }) => `${n}. ${s.title} (${s.status})`).join('; ')}.`,
    `Call ${stepToolOf(list)} now to mark every finished step completed. Leave open only a step that waits on the user or was not done.`,
    'Then end your turn with no further text: your answer above already stands.',
  ].join(' ')
}

/** Tools whose calls are the step list itself, not activity worth listing. */
const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TodoWrite', PLAN_TOOL, STEP_TOOL])

/** Which argument of a tool says what it is doing, first match wins. */
const DETAIL_KEYS: Record<string, readonly string[]> = {
  Bash: ['description', 'command'],
  PowerShell: ['description', 'command'],
  Edit: ['file_path'],
  Write: ['file_path'],
  Read: ['file_path'],
  NotebookEdit: ['notebook_path'],
  Grep: ['pattern'],
  Glob: ['pattern'],
  Agent: ['description'],
  Skill: ['skill'],
  WebFetch: ['url'],
  WebSearch: ['query'],
  ToolSearch: ['query'],
}

const NUDGE_OWN = [
  '# Step tracker',
  'The user watches a live pane that lists your steps. Whenever a request takes more than one step',
  '(two or more distinct actions), before doing any of them call mcp__step-tracker__plan with every step,',
  'in order, each with a short `title` and an `activeForm` in present continuous form (for example "Running tests").',
  'As you work, call mcp__step-tracker__step to set a step `in_progress` when you start it and `completed`',
  'when it is done, keeping exactly one step in_progress at a time. If the plan grows, call',
  'mcp__step-tracker__plan again with the full new list. For a single-step request, skip this.',
].join('\n')

const NUDGE_TASKS = [
  '# Step tracker',
  'The user watches a live pane that lists your steps. Whenever a request takes more than one step',
  '(two or more distinct actions), before doing any of them call TaskCreate once per step, in order,',
  'each with a short `subject` and an `activeForm` in present continuous form (for example "Running tests").',
  'As you work, call TaskUpdate to set a step `in_progress` when you start it and `completed` when it is done,',
  'keeping exactly one step in_progress at a time. If the plan grows, add the new steps with TaskCreate.',
  'For a single-step request, skip this.',
].join('\n')

const NUDGE_TODO = [
  '# Step tracker',
  'The user watches a live pane that lists your steps. Whenever a request takes more than one step',
  '(two or more distinct actions), before doing any of them call TodoWrite with every step, each with',
  'an `activeForm` in present continuous form (for example "Running tests"). Call TodoWrite again whenever',
  'a step starts (`in_progress`) or finishes (`completed`), keeping exactly one step in_progress at a time.',
  'For a single-step request, skip this.',
].join('\n')

// The systemic triggers. The system-prompt nudge above is easy to overlook under a
// long CLAUDE.md, so every prompt also carries a reminder the model reads right
// beside it, and a job that reaches its second tool call with no plan gets one
// more after that call's result.
const PROMPT_REMINDER = [
  '<step-tracker>',
  'Before acting, decide whether this request takes two or more distinct actions (tool calls, edits,',
  'checks). If it does, make your FIRST tool call mcp__step-tracker__plan with every step in order, then',
  'mark each step in_progress and completed with mcp__step-tracker__step as you go. A plain question or a',
  'single-step request needs no plan.',
  '</step-tracker>',
].join('\n')

const WAKE_REMINDER = [
  '<step-tracker>',
  'This is a background job finishing, not a new request: the step list of the current job is kept. If the',
  'job was a recorded step, mark that step completed with mcp__step-tracker__step (by its number) once you',
  'have checked its result, then go on with any steps left. Do not call mcp__step-tracker__plan again.',
  '</step-tracker>',
].join('\n')

const BUSY_REMINDER = [
  '<step-tracker>',
  "Background work of the current job is still running, so this prompt continues that job and its step list",
  'is kept. If the request adds two or more actions, call mcp__step-tracker__plan with the whole list: every',
  'existing step first, titles unchanged (their status is kept), then the new ones. Mark steps with',
  'mcp__step-tracker__step as usual. A plain question needs no change to the list.',
  '</step-tracker>',
].join('\n')

const TOOL_REMINDER_AT = 2
const TOOL_REMINDER = [
  '<step-tracker>',
  `This job has made ${TOOL_REMINDER_AT} tool calls and no steps are recorded. If more actions remain, call`,
  'mcp__step-tracker__plan now with every step of the job (the ones already done included), then',
  'mcp__step-tracker__step as each starts and finishes. If the job is finished, ignore this.',
  '</step-tracker>',
].join('\n')

const STATUSES = new Set<Step['status']>(['pending', 'in_progress', 'completed'])

/** The text a plan or step call answers the model with. */
function describeSteps(list: Step[]): string {
  if (list.length === 0) return 'No steps recorded.'
  const mark = (s: Step) => (s.status === 'completed' ? '[x]' : s.status === 'in_progress' ? '[>]' : '[ ]')
  return list.map((s, i) => `${mark(s)} ${i + 1}. ${s.title}`).join('\n')
}

/** A registered tool's result is a string (or an array of blocks); the engine refuses an object. */
function toolText(text: string) {
  return { result: text }
}

function detailOf(e: { tool: string } & Record<string, unknown>): string {
  const keys = DETAIL_KEYS[String(e.tool)] ?? []
  for (const key of keys) {
    const value = e[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim().replace(/\s+/g, ' ').slice(0, 120)
    }
  }
  return ''
}

function shortTool(tool: string): string {
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(tool)
  return mcp ? `${mcp[1]}:${mcp[2]}` : tool
}

const PHASE_LABEL: Record<Phase, string> = {
  idle: 'idle',
  working: 'working',
  thinking: 'thinking',
  writing: 'writing a reply',
  tool: 'calling a tool',
  waiting: 'waiting for your answer',
  yours: 'your turn',
  background: 'waiting on background work',
}

/** Whether the move is the person's: the turn ended, or a tool waits on them. */
const isPersonsMove = (now: Phase) => now === 'yours' || now === 'waiting'

/** Background task statuses that still count as in flight. */
const IN_FLIGHT = new Set(['running', 'pending', 'backgrounded', 'waiting'])

/** Task types that are watchers, not work: an artifact watch ("monitor", auto-armed on publish) runs for the rest of the
 * session and never hands Claude a result the person is waiting for, so it must not keep the panel on "waiting on jobs". */
const WATCHERS = new Set(['monitor'])

/** The "Now" line while the turn has ended but background work will wake Claude. */
function backgroundText(tasks: PendingTask[]): string {
  const n = tasks.length
  return `waiting on background work · ${n} job${n === 1 ? '' : 's'} running, Claude continues when ${n === 1 ? 'it' : 'they'} finish${n === 1 ? 'es' : ''}`
}

// The jobs box: an orange box beside the steps while the panel waits on jobs.
const JOBS_COLOR = '#ff8c00'
const JOBS_TICK_MS = 2_000
const KEEP_LAUNCHES = 20
const TAIL_MAX = 80
/** Below this body width the jobs box goes under the steps instead of beside them. */
const SIDE_BY_SIDE_MIN = 90

/** `<tmp>/claude/<cwd, every other character a dash>/<session>/tasks`: where Claude Code writes a background shell's output. */
async function taskRootOf($: EngineInterface, cwd: string, sessionId: string): Promise<string | null> {
  // Each name spelled out: the engine lists the variables a module reads from its literal calls.
  const tmp =
    (await $.env.get('CLAUDE_CODE_TMPDIR')) ?? (await $.env.get('TMPDIR')) ?? (await $.env.get('TEMP')) ?? (await $.env.get('TMP'))
  if (!tmp) return null
  return `${tmp.replace(/[\\/]+$/, '')}/claude/${cwd.replace(/[^A-Za-z0-9]/g, '-')}/${sessionId}/tasks`
}

/** The line a progress bar or log last wrote: after the last carriage return, colours stripped. */
function lastLine(text: string): string {
  const lines = text.split('\n').map(l => l.split('\r').filter(p => p.trim() !== '').at(-1) ?? '')
  // eslint-disable-next-line no-control-regex
  const line = (lines.filter(l => l.trim() !== '').at(-1) ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim()
  return line.length > TAIL_MAX ? `${line.slice(0, TAIL_MAX - 1)}…` : line
}

function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** A background job a finished call launched: a Bash command's `backgroundTaskId`, a background Agent's `agentId`. */
function launchOf(tool: string, input: Record<string, unknown>, result: unknown, startedAt: number): Launch | null {
  const out = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const text = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, 120) : '')
  if ((tool === 'Bash' || tool === 'PowerShell') && typeof out.backgroundTaskId === 'string') {
    return { id: out.backgroundTaskId, description: text(input.description) || text(input.command), startedAt }
  }
  if (tool === 'Agent' && out.status === 'async_launched' && typeof out.agentId === 'string') {
    return { id: out.agentId, agentId: out.agentId, description: text(input.description), startedAt }
  }
  return null
}

/** One tick of the jobs box while the panel waits on jobs: the time, and each shell job's last output line. */
async function tickJobs($: EngineInterface): Promise<void> {
  if ((await read($, phase)) !== 'background') return
  const now = await $.clock.now()
  await update($, jobClock, () => now)
  const root = await read($, taskRoot)
  if (!root) return
  const tails: Record<string, string> = {}
  const servers = new Set<string>()
  for (const t of await read($, pending)) {
    if (t.type !== 'shell') continue
    try {
      const out = await $.fs.read(`${root}/${t.id}.output`)
      if (SERVER_OUTPUT.test(out.slice(0, SERVER_SCAN))) servers.add(t.id)
      const line = lastLine(out)
      if (line) tails[t.id] = line
    } catch {
      // No file (yet), or over the read limit: the job shows its time alone.
    }
  }
  await update($, jobTails, () => tails)
  // A shell that turned out to be a server (it printed its address) is not waited on.
  if (servers.size > 0) {
    const all = await read($, pending)
    const left = all.filter(t => !servers.has(t.id))
    await update($, pending, () => left)
    await update($, openServers, up => [...up.filter(t => !servers.has(t.id)), ...all.filter(t => servers.has(t.id))])
    if (left.length === 0) {
      await update($, phase, now => (now === 'background' ? 'yours' : now))
      await refreshStatus($)
    }
  }
}

/** How much of a shell's output is searched for a server's "listening" line: servers print it early. */
const SERVER_SCAN = 64 * 1024

/** A shell command that serves or watches until it is stopped (a dev server, a file watcher): it never finishes, so it
 * never wakes Claude with a result, and is not work the panel waits on. Matched on the command line and the description. */
const SERVER_COMMAND = new RegExp(
  [
    String.raw`\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview|watch|studio|storybook)\b`,
    String.raw`\b(remotion|prisma|drizzle-kit)\s+studio\b|\bstorybook\s+dev\b|\bstart-storybook\b`,
    String.raw`(^|\s)--port[=\s]\d+`,
    String.raw`\b(next|nuxt|astro|remix|vite|ng|vue-cli-service|react-scripts|expo|wrangler)\s+(dev|start|serve|preview)\b`,
    String.raw`(^|[\s;&|])npx\s+(vite|serve|http-server|live-server|nodemon|browser-sync)\b`,
    String.raw`(^|[\s;&|/\\])(vite|nodemon|http-server|live-server|serve|webpack-dev-server|browser-sync)(\s|$)`,
    String.raw`\b(uvicorn|gunicorn|hypercorn|daphne|flask\s+run|streamlit\s+run|jupyter\s+(lab|notebook)|http\.server|runserver)\b`,
    String.raw`\b(rails\s+s(erver)?|php\s+-S|hugo\s+server|jekyll\s+serve|mkdocs\s+serve|docker[\s-]compose\s+up(?![^;&|]*\s-d\b))`,
    String.raw`\b(cargo\s+watch|dotnet\s+watch|tsc\b[^;&|]*\s(-w|--watch)\b)`,
    String.raw`(^|\s)--watch(\s|$)`,
    String.raw`\b(dev|web|api|local|http|static)\s+server\b`,
    // A script named server run directly: `python studio/server.py`, `node server.js`. Not `-m py_compile server.py`.
    String.raw`(^|[\s;&|/\\])(python[\d.]*|py|node|bun|deno|tsx|ruby)(\.exe)?(\s+-(?!(m|c|e|check|-check|-test)\b)[\w-]+)*(\s+run)?\s+(["']?)([^\s;&|"']*[/\\])?server\.(py|[cm]?[jt]s|rb)\b`,
  ].join('|'),
  'i',
)

/** What a server writes once it is up: a "listening"/"ready" line or a local address with a port. */
const SERVER_OUTPUT =
  /\b(listening (on|at)|server (is )?(running|started|listening)|ready (in|on|at)|running on https?:|serving (http|at|on))|\blocal:\s+https?:\/\/|https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+/i

/** A description that says a server or studio is being started ("Start the Remotion studio", "Restart the API server"). */
const SERVER_DESCRIPTION = /\b(start|starts|starting|restart|restarts|restarting|run|runs|running|launch|launches|launching|boot|serve|serves|serving)\b.*\b(studio|server|dev server)\b/i

function isServer(t: { command?: string; description?: string }): boolean {
  return (
    SERVER_COMMAND.test(t.command ?? '') ||
    SERVER_COMMAND.test(t.description ?? '') ||
    SERVER_DESCRIPTION.test(t.description ?? '')
  )
}

/** What the Stop hook lists as still running, in the mod's own shape, watchers left out: the jobs that will wake Claude,
 * and the servers known by their command or description, which are listed but never waited on. */
function pendingOf(
  tasks: ReadonlyArray<{ id: string; type: string; status: string; description: string; command?: string }> | undefined,
): { waited: PendingTask[]; servers: PendingTask[] } {
  const waited: PendingTask[] = []
  const servers: PendingTask[] = []
  for (const t of tasks ?? []) {
    if (!IN_FLIGHT.has(String(t.status)) || WATCHERS.has(String(t.type))) continue
    const list = t.type === 'shell' && isServer(t) ? servers : waited
    list.push({ id: String(t.id), type: String(t.type), description: String(t.description ?? '').slice(0, 120) })
  }
  return { waited, servers }
}

/** The tasks without the shells whose output so far shows a server that is up (its command did not give it away). */
async function withoutServers($: EngineInterface, tasks: PendingTask[]): Promise<PendingTask[]> {
  const root = await read($, taskRoot)
  if (!root || !tasks.some(t => t.type === 'shell')) return tasks
  const kept: PendingTask[] = []
  for (const t of tasks) {
    if (t.type === 'shell') {
      try {
        if (SERVER_OUTPUT.test((await $.fs.read(`${root}/${t.id}.output`)).slice(0, SERVER_SCAN))) continue
      } catch {
        // No output to judge by: kept.
      }
    }
    kept.push(t)
  }
  return kept
}

/** The "Now" line once the turn has ended: why it ended, and whether steps were left open. */
function yourTurnText(reason: EndReason | null, open: number): string {
  const why =
    reason === 'aborted' ? 'interrupted'
    : reason === 'error' ? 'stopped on an error'
    : reason === 'refusal' ? 'Claude declined'
    : 'Claude has stopped'
  return open > 0 ? `your turn · ${why}, ${open} step${open === 1 ? '' : 's'} left open` : `your turn · ${why}`
}

/** How much of the answer's end the summary reads: what it asks of the person is nearly always there. */
const ANSWER_TAIL = 4_000
const ASK_MAX = 100
const WHY_MAX = 160
const ASK_MODEL = 'haiku'
const ASK_TIMEOUT_MS = 20_000

const ASK_SYSTEM = [
  'You read the final message an AI coding assistant sent the user at the end of its turn, and say what it now needs',
  'from the user and why. Reply with exactly two lines, in the language the message is written in, no quotes:',
  '\nDO: one imperative phrase of at most 15 words naming the exact decision or action: the options to pick between,',
  'the command to run, the thing to check or approve. Never a vague phrase such as "answer the question" or "decide".',
  '\nWHY: one clause of at most 20 words saying why it is needed: what is blocked until then, or what goes wrong otherwise.',
  '\nIf the message asks nothing of the user (it only reports finished work), reply NONE alone.',
].join(' ')

/** What the person is asked to do, and why. */
type Ask = { what: string; why: string | null }

function clip(text: string, max: number): string {
  const line = text.trim().replace(/\s+/g, ' ')
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** The summary as one short line, or null for NONE or nothing usable. */
function cleanAsk(text: string, max = ASK_MAX): string | null {
  const line = text.trim().split('\n')[0]?.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\.$/, '').trim() ?? ''
  if (line === '' || /^none\b/i.test(line)) return null
  return clip(line, max)
}

/** The model's reply read as its DO and WHY lines; a reply without the labels is all "what". */
function parseAsk(text: string): Ask | null {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l !== '')
  const whyLine = lines.find(l => /^why\s*:/i.test(l))
  const doLine = lines.find(l => /^do\s*:/i.test(l)) ?? lines.find(l => l !== whyLine)
  const what = cleanAsk((doLine ?? '').replace(/^do\s*:/i, ''))
  if (!what) return null
  return { what, why: whyLine ? cleanAsk(whyLine.replace(/^why\s*:/i, ''), WHY_MAX) : null }
}

/** What a tool that waits on the person asks: the question itself and its choices, or the plan to approve. */
function askOfTool(tool: string, input: Record<string, unknown>): Ask | null {
  if (tool === 'ExitPlanMode') {
    return { what: "Approve or reject Claude's plan", why: 'Claude changes nothing until you approve it' }
  }
  const questions = Array.isArray(input.questions) ? (input.questions as Array<Record<string, unknown>>) : []
  const first = questions[0]
  if (!first || typeof first.question !== 'string' || first.question.trim() === '') return null
  const more = questions.length > 1 ? ` (+${questions.length - 1} more)` : ''
  const labels = (Array.isArray(first.options) ? (first.options as Array<Record<string, unknown>>) : [])
    .map(o => (typeof o.label === 'string' ? o.label.trim() : ''))
    .filter(l => l !== '')
  return {
    what: `Answer: ${clip(first.question, ASK_MAX)}${more}`,
    why: clip(
      labels.length > 0 ? `Claude is paused until you pick: ${labels.join(' / ')}` : 'Claude is paused until you answer',
      WHY_MAX,
    ),
  }
}

/** What to do after a turn that ended without an answer, where no summary can say it. */
function askOfEnd(reason: EndReason | null, open: number): Ask | null {
  const left = open > 0 ? ` with ${open} step${open === 1 ? '' : 's'} unfinished` : ''
  if (reason === 'aborted') return { what: 'Send a prompt to continue or redirect', why: `the turn was interrupted${left}` }
  if (reason === 'error') return { what: 'Send "continue" to retry, or say what to change', why: `the turn stopped on an error${left}` }
  if (reason === 'refusal') return { what: 'Rephrase or change the request', why: `Claude declined to go on${left}` }
  return null
}

/** The fallback when no summary comes: the answer's last question, if it ends with one. */
function lastQuestion(answer: string): Ask | null {
  const tail = answer.trim().split('\n').filter(l => l.trim() !== '').at(-1) ?? ''
  const sentences = tail.replace(/[*_`]/g, '').match(/[^.!?。]*\?/g)
  const question = sentences?.at(-1)?.trim()
  const what = question ? cleanAsk(question.replace(/\?$/, '')) : null
  return what ? { what, why: null } : null
}

/** Asks a small model what the answer wants of the person; kept only while that turn is still the last.
 * Shown only while the phase is `yours`: a turn left waiting on background work asks nothing yet. */
async function summarizeAsk($: EngineInterface, turnId: string, answer: string): Promise<void> {
  let summary: Ask | null
  try {
    const reply = await $.model.complete({
      model: ASK_MODEL,
      system: ASK_SYSTEM,
      prompt: answer.slice(-ANSWER_TAIL),
      maxTokens: 120,
      effort: 'low',
      timeoutMs: ASK_TIMEOUT_MS,
    })
    summary = reply.isAnswered ? parseAsk(reply.text) : lastQuestion(answer)
  } catch {
    summary = lastQuestion(answer)
  }
  if ((await read($, job))?.id !== turnId) return
  // A yellow frame must never be left unexplained: steps still open after an answer that asked nothing clear.
  const open = (await read($, steps)).filter(s => s.status !== 'completed').length
  if (!summary && open > 0) {
    summary = {
      what: "Read Claude's reply, then say how to go on",
      why: `${open} step${open === 1 ? ' is' : 's are'} still open and the reply asked nothing specific`,
    }
  }
  const found = summary
  await update($, ask, () => found?.what ?? null)
  await update($, askWhy, () => found?.why ?? null)
  await refreshStatus($)
}

async function refreshStatus($: EngineInterface): Promise<void> {
  const list = await read($, steps)
  const acts = await read($, activity)
  const now = await read($, phase)
  const wanted = isPersonsMove(now) ? await read($, ask) : null
  const done = list.filter(s => s.status === 'completed').length
  const current = list.find(s => s.status === 'in_progress')
  const running = [...acts].reverse().find(a => !a.isDone)

  const parts: string[] = []
  if (list.length > 0) {
    parts.push(`${done}/${list.length}${current ? ` ${current.title}` : ''}`)
  }
  if (running) {
    parts.push(`${shortTool(running.tool)}${running.detail ? ` ${running.detail.slice(0, 48)}` : ''}`)
  } else if (now !== 'idle') {
    parts.push(PHASE_LABEL[now])
  }
  if (isPersonsMove(now) && running) parts.push(PHASE_LABEL[now])
  if (wanted) parts.push(`→ ${wanted}`)

  $.ui.status(parts.length > 0 ? `steps: ${parts.join(' · ')}` : undefined)
}

async function noteAgent($: EngineInterface, agentId: string): Promise<void> {
  const known = await read($, agents)
  if (known.some(a => a.id === agentId)) return
  const list = await $.agent.list()
  const info = list.find(a => a.id === agentId)
  const run: AgentRun = {
    id: agentId,
    type: info?.type ?? 'agent',
    description: info?.description ?? '',
    startedAt: await $.clock.now(),
  }
  await update($, agents, l => (l.some(a => a.id === agentId) ? l : [...l, run]))
}

type Table = Pick<Elements[RenderSurface], 'Box' | 'Text' | 'Button'>

/** The tracker as drawn in the band above the prompt and in the pane alike. */
async function drawTracker($: EngineInterface, { Box, Text, Button }: Table, columns: number) {
  const list = await read($, steps)
  const acts = await read($, activity)
  const runs = await read($, agents)
  const now = await read($, phase)
  const current = await read($, job)
  const jobs = await read($, history)
  const isExpanded = await read($, isPromptExpanded)
  const view = await read($, viewIndex)
  const reason = await read($, endReason)
  const tasks = await read($, pending)
  const up = await read($, openServers)
  const stored = await read($, ask)
  const storedWhy = await read($, askWhy)

  // The person's move: the frame turns from Claude's colour to a call for them.
  // Background work in flight is not: Claude's turn ended, its notification wakes him.
  const isYours = isPersonsMove(now)
  const isBackground = now === 'background'
  const open = list.filter(s => s.status !== 'completed').length
  // What they are asked to do and why: the question being put, the answer's summary, or how the turn ended.
  const asked: Ask | null = !isYours ? null
    : stored ? { what: stored, why: storedWhy }
    : now === 'yours' ? askOfEnd(reason, open)
    : null
  const wanted = asked?.what ?? null
  const frameColor = !isYours ? 'claude' : now === 'yours' && open === 0 ? 'success' : 'warning'
  const nowText = now === 'yours' ? yourTurnText(reason, open) : isBackground ? backgroundText(tasks) : PHASE_LABEL[now]

  // The header is the live job, or the history job the arrows browse. A new job
  // starts with an empty list; earlier jobs are reached with the arrows alone.
  const viewed = view !== null ? jobs[view] : undefined
  const isPrevious = viewed !== undefined
  const shown = isPrevious ? viewed.steps : list
  const labelled = isPrevious ? viewed : current
  const label = labelled?.prompt ?? ''
  const full = labelled?.fullPrompt ?? label
  const done = shown.filter(s => s.status === 'completed').length
  const liveDone = list.filter(s => s.status === 'completed').length
  const recent = acts.slice(-SHOW_ACTIVITY)

  // Positions, oldest first: every history job, then the live one.
  const total = jobs.length + (current ? 1 : 0)
  const pos = view !== null && isPrevious ? view + 1 : total
  const title = isPrevious ? `Job ${pos}/${total}` : 'Steps'

  // [more] only when the header row hides part of the prompt: the excerpt cut it
  // (length or line breaks) or the row is wider than the body and gets truncated.
  const countText = shown.length > 0 ? `  ${done}/${shown.length} done` : ''
  const arrowsWidth = jobs.length > 0 ? ` ◀ ${pos}/${total} ▶`.length + 1 : 0
  // The jobs box: beside the steps once a turn has ended with jobs or servers still running, under them when narrow.
  const waited = isBackground ? tasks : []
  const hasJobs = (isBackground || now === 'yours') && !isPrevious && waited.length + up.length > 0
  const isSideBySide = hasJobs && columns >= SIDE_BY_SIDE_MIN
  const jobsWidth = isSideBySide ? Math.min(48, Math.floor(columns * 0.4)) : columns
  const stepsColumns = isSideBySide ? columns - jobsWidth - 1 : columns

  const rowWidth = title.length + countText.length + 4 + label.length + arrowsWidth + 2
  const hasMore = label !== '' && (full !== label || rowWidth > stepsColumns)

  const stepsBox = (
    <Box flexDirection="column" borderStyle="round" borderColor={frameColor} paddingX={1} flexGrow={1} flexShrink={1}>
      <Box justifyContent="space-between">
        <Box flexGrow={1} flexShrink={1}>
          <Text bold dimColor={isPrevious}>{title}</Text>
          <Text dimColor>{countText}</Text>
          {isYours && !isPrevious && <Text bold color={frameColor}>{'  · your turn'}</Text>}
          {isBackground && !isPrevious && <Text bold color="claude">{'  · waiting on jobs'}</Text>}
          {label !== '' && !isExpanded && <Text dimColor wrap="truncate-end">{'  · '}{label}</Text>}
          {hasMore && (
            <Button
              key="prompt"
              plain
              dimColor
              label={isExpanded ? ' [less]' : ' [more]'}
              onPress={() => update($, isPromptExpanded, v => !v)}
            />
          )}
        </Box>
        {jobs.length > 0 && (
          <Box flexShrink={0} marginLeft={1}>
            <Button key="older" plain dimColor={pos <= 1} label="◀" onPress={() => void pageHistory($, 'older')} />
            <Text dimColor> {pos}/{total} </Text>
            <Button key="newer" plain dimColor={!isPrevious} label="▶" onPress={() => void pageHistory($, 'newer')} />
          </Box>
        )}
      </Box>

      {hasMore && isExpanded && (
        <Text dimColor wrap="wrap">{full}</Text>
      )}

      {shown.length === 0 && (
        <Text dimColor wrap="wrap">
          {current ? 'No steps recorded for this job yet.' : 'No steps yet. Claude lists them here when a job takes more than one.'}
        </Text>
      )}

      {shown.map((step, i) => (
        <Box key={step.id} flexDirection="column">
          <Text
            wrap="truncate-end"
            bold={!isPrevious && step.status === 'in_progress'}
            dimColor={isPrevious || step.status === 'completed'}
            color={
              isPrevious ? undefined
              : step.status === 'in_progress' ? (isYours ? 'warning' : 'claude')
              : step.status === 'completed' ? 'success'
              : undefined
            }
          >
            {step.status === 'completed' ? '✓' : step.status === 'in_progress' ? (isYours && !isPrevious ? '⏸' : '▶') : '○'} {i + 1}. {step.title}
          </Text>
          {!isPrevious && step.status === 'in_progress' && isYours && (
            <Text color="warning" wrap="truncate-end">
              {'     '}waiting for you{wanted ? `: ${wanted}` : ''}
            </Text>
          )}
          {!isPrevious && step.status === 'in_progress' && isBackground && (
            <Text dimColor wrap="truncate-end">
              {'     '}waiting on background work{step.activeForm ? ` · ${step.activeForm}…` : ''}
            </Text>
          )}
          {!isPrevious && step.status === 'in_progress' && !isYours && !isBackground && step.activeForm && (
            <Text dimColor wrap="truncate-end">
              {'     '}{step.activeForm}…
            </Text>
          )}
        </Box>
      ))}

      {isPrevious && current && (
        <Text dimColor wrap="truncate-end">
          {'  '}now: {current.prompt || '(no prompt text)'} ·{' '}
          {list.length > 0 ? `${liveDone}/${list.length} done` : 'no steps recorded yet'}
        </Text>
      )}

      <Box marginTop={1}>
        <Text bold>Now</Text>
        {isYours ? <Text bold color={frameColor}> {nowText}</Text> : <Text dimColor> {nowText}</Text>}
      </Box>

      {wanted && (
        <Text bold color={frameColor} wrap="wrap">
          {'  '}→ {wanted}
        </Text>
      )}
      {asked?.why && (
        <Text color={frameColor} wrap="wrap">
          {'    '}why: {asked.why}
        </Text>
      )}

      {runs.map(run => (
        <Text wrap="truncate-end" color="claude">
          {'  '}⟳ {run.type}{run.description ? `: ${run.description}` : ''}
        </Text>
      ))}

      {recent.length === 0 && (now === 'idle' || now === 'yours') && (
        <Text dimColor>{'  '}nothing running</Text>
      )}

      {recent.map(a => (
        <Text wrap="truncate-end" dimColor={a.isDone} color={a.isError ? 'error' : undefined}>
          {'  '}{a.isDone ? (a.isError ? '✗' : '·') : '▶'} {shortTool(a.tool)}
          {a.detail ? ` ${a.detail}` : ''}
          {a.agentId ? ' (agent)' : ''}
        </Text>
      ))}
    </Box>
  )
  if (!hasJobs) return stepsBox

  // Each job: what it is, how long it has run, and its progress: a shell's last
  // output line, or the subagent's latest tool call.
  const launched = await read($, launches)
  const tails = await read($, jobTails)
  const clock = await read($, jobClock)
  const jobsBox = (
    <Box flexDirection="column" borderStyle="round" borderColor={JOBS_COLOR} paddingX={1} width={jobsWidth} flexShrink={0}>
      <Box>
        <Text bold color={JOBS_COLOR}>Background jobs</Text>
        <Text dimColor>{`  ${waited.length + up.length} running`}</Text>
      </Box>
      {waited.map(t => {
        const launch = launched.find(l => l.id === t.id || l.agentId === t.id)
        const since = launch && clock > 0 ? ` · ${elapsed(clock - launch.startedAt)}` : ''
        const agentId = launch?.agentId ?? (t.type === 'subagent' ? t.id : undefined)
        const last = agentId ? [...acts].reverse().find(a => a.agentId === agentId) : undefined
        const progress = tails[t.id] ?? (last ? `${last.isDone ? '·' : '▶'} ${shortTool(last.tool)}${last.detail ? ` ${last.detail}` : ''}` : '')
        return (
          <Box key={t.id} flexDirection="column">
            <Box>
              <Text wrap="truncate-end" color={JOBS_COLOR}>
                ⏳ {t.type}{t.description || launch?.description ? `: ${t.description || launch?.description}` : ''}
              </Text>
              <Box flexShrink={0}>
                <Text dimColor>{since}</Text>
              </Box>
            </Box>
            <Text wrap="truncate-end" dimColor>{'   '}{progress || 'running…'}</Text>
          </Box>
        )
      })}
      {up.map(t => (
        <Box key={t.id} flexDirection="column">
          <Text wrap="truncate-end" color={JOBS_COLOR}>● server{t.description ? `: ${t.description}` : ''}</Text>
          <Text wrap="truncate-end" dimColor>{'   '}stays open, nothing to wait for</Text>
        </Box>
      ))}
    </Box>
  )

  return isSideBySide ? (
    <Box flexDirection="row" gap={1}>
      {stepsBox}
      {jobsBox}
    </Box>
  ) : (
    <Box flexDirection="column">
      {stepsBox}
      {jobsBox}
    </Box>
  )
}

/** Previous jobs, newest first, each with the steps it recorded. */
async function drawHistory($: EngineInterface, { Box, Text }: Table) {
  const jobs = await read($, history)

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold>Previous jobs</Text>
      {jobs.length === 0 && <Text dimColor>None yet. A job is kept here once the next prompt starts.</Text>}
      {[...jobs].reverse().map((j, i) => {
        const done = j.steps.filter(s => s.status === 'completed').length
        return (
          <Box key={j.id} flexDirection="column" marginTop={1}>
            <Text wrap="truncate-end">
              {jobs.length - i}. {j.prompt || '(no prompt text)'}
            </Text>
            <Text dimColor>{'   '}{done}/{j.steps.length} done</Text>
            {j.steps.map((step, k) => (
              <Text dimColor={step.status === 'completed'} wrap="truncate-end">
                {'   '}{step.status === 'completed' ? '✓' : step.status === 'in_progress' ? '▶' : '○'} {k + 1}. {step.title}
              </Text>
            ))}
          </Box>
        )
      })}
    </Box>
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'steps',
      description:
        'Show the step tracker above the prompt; "/steps history" lists previous jobs, "/steps hide" hides it, "/steps pane" opens it as a pane, "/steps reset" clears it',
      argumentHint: '[history|hide|pane|reset]',
    })
    await $.tool.register({
      name: 'plan',
      description:
        'Record the ordered list of steps you will take for the current request, shown live to the user. ' +
        'Replaces any previous list. Each step has a short title and an activeForm (present continuous, e.g. "Running tests").',
      inputSchema: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: { title: { type: 'string' }, activeForm: { type: 'string' } },
              required: ['title'],
            },
          },
        },
        required: ['steps'],
      },
    })
    await $.tool.register({
      name: 'step',
      description:
        'Update one recorded step by its 1-based index: status in_progress when you start it, completed when done. ' +
        'Keep exactly one step in_progress at a time.',
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: 'integer', minimum: 1 },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          title: { type: 'string' },
          activeForm: { type: 'string' },
        },
        required: ['index', 'status'],
      },
    })
    // The jobs box's clock and output tails; a tick does nothing unless the panel waits on jobs.
    $.clock.every(JOBS_TICK_MS, () => void tickJobs($))
    // The band is the default; a pane left open by an earlier load is closed here.
    await $.ui.close({ id: PANE })
    await $.ui.close({ id: HISTORY_PANE })
    await refreshStatus($)

    return next(e)
  })

  on('command.run', { command: 'steps' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'reset') {
      await update($, steps, () => [])
      await update($, activity, () => [])
      await update($, agents, () => [])
      await refreshStatus($)
      return { text: 'Step tracker cleared.' }
    }
    if (arg === 'hide') {
      await update($, isBandHidden, () => true)
      await $.ui.close({ id: PANE })
      await $.ui.close({ id: HISTORY_PANE })
      return { text: 'Step tracker hidden. /steps shows it again.' }
    }
    if (arg === 'pane') {
      const opened = await $.ui.open({ id: PANE, title: 'Steps' })
      return { text: opened.isPlaced ? 'Step tracker pane opened.' : `Step tracker pane waiting: ${opened.reason}` }
    }
    if (arg === 'history') {
      const jobs = await read($, history)
      const opened = await $.ui.open({ id: HISTORY_PANE, title: 'Previous jobs' })
      return {
        text: opened.isPlaced
          ? `History pane opened: ${jobs.length} previous job(s). Esc returns to the prompt; ctrl+x x closes it.`
          : `History pane waiting: ${opened.reason}`,
      }
    }
    await update($, isBandHidden, () => false)
    await $.ui.close({ id: PANE })
    return { text: 'Step tracker shown above the prompt.' }
  })

  // The nudge: ask Claude to record multi-step work with its task tools, so
  // the pane has something to show even for jobs it would otherwise just do.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const hasOwn = e.tools.includes(PLAN_TOOL) && e.tools.includes(STEP_TOOL)
    const hasTasks = e.tools.includes('TaskCreate') && e.tools.includes('TaskUpdate')
    const hasTodo = e.tools.includes('TodoWrite')
    const text = hasOwn ? NUDGE_OWN : hasTasks ? NUDGE_TASKS : hasTodo ? NUDGE_TODO : null
    if (text === null) return composed

    return { sections: [...composed.sections, { id: 'step-tracker', text, scope: 'session' }] }
  })

  // The per-prompt trigger: a block the model reads beside the prompt as typed,
  // never shown to the person. Attached on the way down, before the turn starts.
  // A background job's notice that starts a turn of its own continues the job that
  // launched it: the turn it starts keeps the step list (`isWake`), and Claude reads
  // a reminder to close the step the job belonged to instead of planning anew.
  // A prompt delivered into a running turn starts none, and leaves the flag alone.
  // So does a prompt the person sends while the panel waits on jobs: the job is still
  // under way, and the steps its jobs belong to must stay to be closed.
  on('prompt.submit', async ($, e, next) => {
    const isNotice = e.origin?.kind === 'task-notification'
    const isBusy = !isNotice && (await read($, phase)) === 'background'
    if (e.turnId === undefined) await update($, isWake, () => isNotice || isBusy)
    const reminder = isNotice ? WAKE_REMINDER : isBusy ? BUSY_REMINDER : PROMPT_REMINDER
    return next({ ...e, context: [...(e.context ?? []), reminder] })
  })

  // The mod's own tools: work on every build, whether or not TaskCreate exists.
  on('tool.call', { tool: PLAN_MATCH }, async ($, e) => {
    const raw = (e as unknown as Record<string, unknown>).steps
    if (!Array.isArray(raw)) return { deny: 'plan: `steps` must be an array of { title, activeForm? }.' }
    const list: Step[] = []
    for (const [i, item] of raw.entries()) {
      const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
      const title = rec.title
      const activeForm = rec.activeForm
      if (typeof title !== 'string' || title.trim() === '') return { deny: `plan: step ${i + 1} has no title.` }
      list.push({
        id: `plan-${i + 1}`,
        title: title.trim(),
        status: 'pending',
        ...(typeof activeForm === 'string' && activeForm.trim() ? { activeForm: activeForm.trim() } : {}),
      })
    }
    // A plan recorded again (grown mid-job, or extended by a prompt sent while jobs
    // run) keeps the status of every step it repeats by title.
    const before = await read($, steps)
    for (const step of list) {
      const kept = before.find(s => s.title === step.title)
      if (kept) step.status = kept.status
    }
    await update($, steps, () => list)
    await refreshStatus($)

    return toolText(`Recorded ${list.length} step(s):\n${describeSteps(list)}`)
  })

  on('tool.call', { tool: STEP_MATCH }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const index = typeof input.index === 'number' ? Math.trunc(input.index) : NaN
    const status = input.status
    if (!Number.isInteger(index) || index < 1) return { deny: 'step: `index` must be a 1-based integer.' }
    if (typeof status !== 'string' || !STATUSES.has(status as Step['status'])) {
      return { deny: 'step: `status` must be pending, in_progress or completed.' }
    }
    const current = await read($, steps)
    if (index > current.length) return { deny: `step: there are only ${current.length} step(s); call plan first.` }
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined
    const activeForm = typeof input.activeForm === 'string' && input.activeForm.trim() ? input.activeForm.trim() : undefined
    // Starting a step finishes the ones started before it: Claude keeps one in progress
    // at a time and often forgets to close the last before moving on.
    const isStart = status === 'in_progress'
    const closed = isStart ? current.filter((s, i) => i < index - 1 && s.status === 'in_progress').map(s => s.title) : []
    const list = await update($, steps, l =>
      l.map((s, i) =>
        i === index - 1
          ? { ...s, status: status as Step['status'], ...(title ? { title } : {}), ...(activeForm ? { activeForm } : {}) }
          : isStart && i < index - 1 && s.status === 'in_progress' ? { ...s, status: 'completed' as const }
          : s,
      ),
    )
    await refreshStatus($)

    const note = closed.length > 0 ? `\n(Marked completed, as a later step started: ${closed.join('; ')}.)` : ''
    return toolText(`${describeSteps(list)}${note}`)
  })

  // Steps: Claude's own task tools are the source of truth.
  on('tool.call', { tool: 'TaskCreate' }, async ($, e, next) => {
    const ran = await next(e)
    const task = ran.deny === undefined && ran.isError !== true ? ran.result?.task : undefined
    if (task) {
      const step: Step = {
        id: task.id,
        title: e.subject,
        status: 'pending',
        ...(e.activeForm ? { activeForm: e.activeForm } : {}),
      }
      // A new task after a fully finished list starts a fresh list.
      await update($, steps, list => {
        const base = list.length > 0 && list.every(s => s.status === 'completed') ? [] : list
        return [...base.filter(s => s.id !== step.id), step]
      })
      await refreshStatus($)
    }

    return ran
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true) {
      const { taskId, subject, activeForm } = e
      const status = e.status === 'deleted' ? undefined : e.status
      await update($, steps, list =>
        e.status === 'deleted'
          ? list.filter(s => s.id !== taskId)
          : list.map(s =>
              s.id === taskId
                ? {
                    ...s,
                    title: subject ?? s.title,
                    status: status ?? s.status,
                    ...(activeForm ? { activeForm } : {}),
                  }
                : s,
            ),
      )
      await refreshStatus($)
    }

    return ran
  })

  on('tool.call', { tool: 'TaskList' }, async ($, e, next) => {
    const ran = await next(e)
    const tasks = ran.deny === undefined && ran.isError !== true ? ran.result?.tasks : undefined
    if (tasks) {
      await update($, steps, list => {
        const byId = new Map(list.map(s => [s.id, s] as const))
        return tasks.map(t => {
          const old = byId.get(t.id)
          return { id: t.id, title: t.subject, status: t.status, ...(old?.activeForm ? { activeForm: old.activeForm } : {}) }
        })
      })
      await refreshStatus($)
    }

    return ran
  })

  on('tool.call', { tool: 'TodoWrite' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true) {
      await update($, steps, () =>
        e.todos.map((t, i) => ({
          id: `todo-${i}`,
          title: t.content,
          status: t.status,
          ...(t.activeForm ? { activeForm: t.activeForm } : {}),
        })),
      )
      await refreshStatus($)
    }

    return ran
  })

  // Activity: every other tool call, in the main loop or a subagent's.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    if (TASK_TOOLS.has(tool)) return next(e)

    // The guard: a plan with open steps and none in progress means Claude is working
    // on something the pane does not show. Main loop only; judged before the call runs.
    if (!e.agentId && !UNGUARDED.has(tool)) {
      const list = await read($, steps)
      const hasOpen = list.some(s => s.status !== 'completed')
      if (hasOpen && !list.some(s => s.status === 'in_progress')) return { deny: noStepText(list) }
    }

    const startedAt = await $.clock.now()
    const id = e.tool_use_id ?? `${tool}-${startedAt}`
    const item: Activity = {
      id,
      tool,
      detail: detailOf(e as { tool: string } & Record<string, unknown>),
      startedAt,
      isDone: false,
      ...(e.agentId ? { agentId: e.agentId } : {}),
    }
    await update($, activity, list => [...list, item].slice(-KEEP_ACTIVITY))
    if (e.agentId) await noteAgent($, e.agentId)
    const isAsk = !e.agentId && ASK_TOOLS.has(tool)
    if (isAsk) {
      const asked = askOfTool(tool, e as unknown as Record<string, unknown>)
      await update($, ask, () => asked?.what ?? null)
      await update($, askWhy, () => asked?.why ?? null)
      await update($, phase, () => 'waiting')
    }
    await refreshStatus($)

    const ran = await next(e)
    if (isAsk) {
      await update($, phase, now => (now === 'waiting' ? 'working' : now))
      await update($, ask, () => null)
    await update($, askWhy, () => null)
      await update($, askWhy, () => null)
    }

    const isError = ran.deny !== undefined || ran.isError === true
    const launch = isError ? null : launchOf(tool, e as unknown as Record<string, unknown>, ran.result, startedAt)
    if (launch) await update($, launches, list => [...list.filter(l => l.id !== launch.id), launch].slice(-KEEP_LAUNCHES))
    await update($, activity, list =>
      list.map(a => (a.id === id ? { ...a, isDone: true, ...(isError ? { isError: true } : {}) } : a)),
    )
    await refreshStatus($)

    // The safety net: the main loop's second tool call of a job that recorded no
    // plan carries a reminder after its result. Once per job, never for a subagent.
    if (e.agentId || ran.deny !== undefined) return ran
    const own = (await read($, activity)).filter(a => !a.agentId).length
    const planned = (await read($, steps)).length > 0
    if (own !== TOOL_REMINDER_AT || planned) return ran

    return { ...ran, context: [...(ran.context ?? []), TOOL_REMINDER] }
  })

  // Phase between tool calls: thinking, writing, or preparing a tool call.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)

    const stream = next(e)
    let current: Phase | null = null
    for await (const chunk of stream) {
      const next_: Phase | null =
        chunk.kind === 'thinking' ? 'thinking'
        : chunk.kind === 'text' ? 'writing'
        : chunk.kind === 'tool' || chunk.kind === 'input' ? 'tool'
        : null
      if (next_ !== null && next_ !== current) {
        current = next_
        try {
          await update($, phase, () => next_)
        } catch {
          // A missed phase write never interrupts the model's stream.
        }
      }
      yield chunk
    }

    return await stream.result
  })

  on('turn.start', async ($, e, next) => {
    // A subagent's or teammate's run is part of the current job, not a new one;
    // so is the Stop check's own re-prompt, should it arrive as a turn.
    if (e.agentId || e.text.includes(STOP_MARK)) return next(e)

    // A background job's notice: the same job goes on, its steps, activity and
    // launches kept; only what belonged to the turn that ended is cleared.
    if (await read($, isWake)) {
      await update($, isWake, () => false)
      await update($, phase, () => 'working')
      await update($, endReason, () => null)
      await update($, pending, () => [])
      await update($, ask, () => null)
    await update($, askWhy, () => null)
      await update($, heldAnswer, () => null)
      await update($, viewIndex, () => null)
      await refreshStatus($)
      return next(e)
    }

    // Every prompt is a new job: the previous one, if it recorded steps, goes to history.
    const now = await $.clock.now()
    const previous = await read($, job)
    const previousSteps = await read($, steps)
    if (previousSteps.length > 0) {
      const finished: Job = {
        id: previous?.id ?? `job-${now}`,
        prompt: previous?.prompt ?? '',
        ...(previous?.fullPrompt ? { fullPrompt: previous.fullPrompt } : {}),
        startedAt: previous?.startedAt ?? now,
        endedAt: now,
        steps: previousSteps,
      }
      await update($, history, list => [...list, finished].slice(-KEEP_HISTORY))
    }
    const full = e.text.trim()
    await update($, job, () => ({
      id: e.turnId,
      prompt: excerpt(e.text),
      fullPrompt: full.length > FULL_PROMPT_MAX ? `${full.slice(0, FULL_PROMPT_MAX - 1)}…` : full,
      startedAt: now,
      steps: [],
    }))
    await update($, isPromptExpanded, () => false)
    await update($, viewIndex, () => null)
    await update($, steps, () => [])
    await update($, activity, () => [])
    await update($, agents, () => [])
    await update($, phase, () => 'working')
    await update($, endReason, () => null)
    await update($, pending, () => [])
    await update($, ask, () => null)
    await update($, askWhy, () => null)
    await update($, heldAnswer, () => null)
    await refreshStatus($)

    return next(e)
  })

  // Background work still running at the end of a turn (a backgrounded shell
  // command, a background subagent): the Stop hook lists it. Its notification
  // wakes Claude, so the end of that turn is not the person's move. The Stop
  // hook and turn.complete may come in either order: each reads what the other
  // wrote, so the phase is the same whichever lands last.
  on('classic.Stop', async ($, e, next) => {
    if (e.agent_id) return next(e)
    const found = pendingOf(e.background_tasks)
    let tasks = found.waited
    if (tasks.length > 0 && (await read($, taskRoot)) === null) {
      const root = await taskRootOf($, e.cwd, e.session_id).catch(() => null)
      await update($, taskRoot, () => root)
    }
    tasks = await withoutServers($, tasks)
    await update($, pending, () => tasks)
    await update($, openServers, () => [...found.servers, ...found.waited.filter(t => !tasks.some(k => k.id === t.id))])

    // The stop check: Claude ending a turn with steps never marked completed is sent
    // back once per job to mark them (or leave open the ones that wait on the person).
    // Not while background work will wake it, and never twice in a row.
    const list = await read($, steps)
    const isOpen = list.some(s => s.status !== 'completed')
    if (tasks.length === 0 && isOpen && !e.stop_hook_active && (await read($, heldAnswer)) === null) {
      await update($, heldAnswer, () => e.last_assistant_message ?? '')
      await update($, phase, () => 'working')
      await update($, endReason, () => null)
      await refreshStatus($)
      const ran = await next(e)
      return ran.block !== undefined ? ran : { ...ran, block: openStepsText(list) }
    }

    const reason = await read($, endReason)
    if (tasks.length > 0 && reason === 'answer') {
      await update($, phase, now => (now === 'yours' ? 'background' : now))
    } else {
      await update($, phase, now => (now === 'background' ? 'yours' : now))
    }
    await tickJobs($)
    await refreshStatus($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) {
      const gone = e.agentId
      await update($, agents, list => list.filter(a => a.id !== gone))
      return next(e)
    }
    const tasks = await read($, pending)
    await update($, phase, () => (e.reason === 'answer' && tasks.length > 0 ? 'background' : 'yours'))
    await update($, endReason, () => e.reason)
    await update($, activity, list => list.map(a => (a.isDone ? a : { ...a, isDone: true })))
    await tickJobs($)
    await refreshStatus($)

    // What the answer asks of the person, summarized off the turn's own dispatch
    // so the end of the turn never waits on it. A newer turn drops a late summary.
    // After the Stop check, the answer that counts is the one it held, not the step bookkeeping after it.
    const held = await read($, heldAnswer)
    const answer = held ? `${held}\n\n${e.answer}`.trim() : e.answer
    if (e.reason === 'answer' && answer.trim() !== '') {
      const { turnId } = e
      $.clock.after(0, () => void summarizeAsk($, turnId, answer))
    }

    return next(e)
  })

  // The bottom panel: the band directly above the prompt. Drawn while there is
  // something to show (steps, or a turn running); hidden by /steps hide or a survey.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, steps)
    const jobs = await read($, history)
    const now = await read($, phase)
    const hidden = await read($, isBandHidden)
    const up = await read($, openServers)
    const isQuiet =
      e.props.hasSurvey || hidden ||
      (list.length === 0 && jobs.length === 0 && (now === 'idle' || (now === 'yours' && up.length === 0)))
    if (isQuiet) return next(e)

    return drawTracker($, $.ui.resolve(e), e.props.bodyColumns)
  })

  // The same tracker as a pane, for anyone who prefers a sidebar: /steps pane.
  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => drawTracker($, $.ui.resolve(e), e.props.bodyColumns))

  // Previous jobs: /steps history.
  on('ui.render', { component: 'Pane', requestId: HISTORY_PANE }, ($, e) => drawHistory($, $.ui.resolve(e)))
}
