export type StepStatus = 'pending' | 'in_progress' | 'completed'

export type Step = {
  id: string
  title: string
  status: StepStatus
  activeForm?: string
}

export type Activity = {
  id: string
  tool: string
  detail: string
  agentId?: string
  startedAt: number
  isDone: boolean
  isError?: boolean
}

export type AgentRun = {
  id: string
  type: string
  description: string
  startedAt: number
}

/**
 * What the main loop is doing. `idle` before any turn; `yours` once a turn
 * has ended (the person's move); `waiting` while a tool waits on the person
 * (AskUserQuestion, ExitPlanMode); `background` once a turn has ended with
 * background work (a backgrounded shell command, a background subagent) still
 * running, whose notification will wake Claude: not the person's move.
 */
export type Phase = 'idle' | 'working' | 'thinking' | 'writing' | 'tool' | 'waiting' | 'yours' | 'background'

/** One background task still running when the last turn ended, as the Stop hook listed it. */
export type PendingTask = {
  id: string
  /** `shell`, `subagent`, `monitor`, `workflow`, ... */
  type: string
  description: string
}

/** A background job Claude launched (a Bash `run_in_background` command, a background subagent), as its launching call answered. */
export type Launch = {
  /** The background task id the Stop hook lists it under (a subagent's is its agent id). */
  id: string
  description: string
  startedAt: number
  /** The subagent's id, whose tool calls show its progress. */
  agentId?: string
}

/** Why the last main-loop turn ended, for the "your turn" line. */
export type EndReason = 'answer' | 'aborted' | 'refusal' | 'error'

/** One job: the prompt that started a turn and the steps recorded during it. */
export type Job = {
  id: string
  /** A one-line excerpt of the prompt, for the header row. */
  prompt: string
  /** The prompt as typed (capped), shown when the header is expanded. */
  fullPrompt?: string
  startedAt: number
  endedAt?: number
  steps: Step[]
}

declare module 'claude-code' {
  interface PluginState {
    'step-tracker': {
      steps: Step[]
      activity: Activity[]
      agents: AgentRun[]
      phase: Phase
      /** Why the last main-loop turn ended; null while one runs. */
      endReason: EndReason | null
      /** Background work still running when the last turn ended (from the Stop hook); empty while a turn runs. */
      pending: PendingTask[]
      /** Servers and watchers still up when the last turn ended: listed in the jobs box, never waited on. */
      openServers: PendingTask[]
      /** What the last answer asks of the person, in a few words (a small model's summary); null when nothing, or while a turn runs. */
      ask: string | null
      /** Why `ask` is needed (what is blocked until then), from the same summary or the waiting tool's choices; null when not known. */
      askWhy: string | null
      /** The answer Claude gave when the Stop check sent it back to close open steps (once per job); null until then. */
      heldAnswer: string | null
      /** Whether the next main-loop turn continues the current job: started by a background job's notice, or by a prompt sent while the panel waited on jobs. */
      isWake: boolean
      /** Background jobs launched this session, newest last (capped). */
      launches: Launch[]
      /** Each running shell job's last line of output, by task id, read while the panel waits on jobs. */
      jobTails: Record<string, string>
      /** The time the jobs box last ticked, for its elapsed times. */
      jobClock: number
      /** Where the session keeps background shell output (`<tmp>/claude/<cwd>/<session>/tasks`), from the Stop hook; null until then. */
      taskRoot: string | null
      isBandHidden: boolean
      /** Whether the header shows the whole prompt instead of its excerpt. */
      isPromptExpanded: boolean
      /** The history job the band is browsing (an index into `history`), or null for the live job. */
      viewIndex: number | null
      job: Job | null
      history: Job[]
    }
  }
}
