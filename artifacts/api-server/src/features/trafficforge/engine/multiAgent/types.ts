// Shared types for the multi-agent scenario runner (Planner → Executor →
// Healer). Unlike the swarm's random clicking, this takes a high-level goal
// ("verify premium login flow") and reports a verified pass/fail plus the exact
// step that broke and any recovery the Healer attempted.

export type StepAction =
  | { type: 'navigate'; url: string }
  | { type: 'click'; role: string; name: string; selector?: string }
  | { type: 'fill'; role: string; name: string; value: string; selector?: string }
  | { type: 'expect_text'; text: string }
  | { type: 'expect_url'; pattern: string }
  | { type: 'wait_for'; role: string; name: string; selector?: string }
  | { type: 'wait_ms'; ms: number };

export interface TestPlanStep {
  index: number;
  description: string;       // human-readable, e.g. "Click the Login button"
  action: StepAction;
  expected: string;          // what should happen after this step
}

export interface TestPlan {
  goal: string;
  rawMarkdown: string;       // original markdown returned by Planner (for audit)
  steps: TestPlanStep[];
  dataRequirements: string[];  // e.g. "premium account credentials"
  generatedBy: string;         // model used
}

export type StepStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'healed'      // initially failed, Healer recovered
  | 'skipped';

export interface StepResult {
  step: TestPlanStep;
  status: StepStatus;
  startedAt: number;
  finishedAt: number;
  error?: string;
  healAttempts?: HealAttempt[];
  screenshot?: string | null;
  url?: string;
  /** Milliseconds for DOMContentLoaded — set on navigate steps only. */
  pageLoadMs?: number;
  /** JS console errors captured during this step. */
  consoleErrors?: string[];
  /** Network requests that returned 4xx/5xx during this step. */
  networkErrors?: { url: string; status: number }[];
}

export interface HealAttempt {
  reason: string;                 // what the Executor failed on
  diagnosis: string;              // what the Healer concluded from DOM
  proposedAction: StepAction;     // Healer's replacement action
  succeeded: boolean;
  ledToError?: string;
}

export type ScenarioStatus = 'planning' | 'running' | 'passed' | 'failed' | 'aborted' | 'error';

export interface ScenarioFailureNarrative {
  cause: string;
  fix: string;
  model: string;
}

export interface ScenarioRunSummary {
  runId: string;
  goal: string;
  targetUrl: string;
  status: ScenarioStatus;
  plan: TestPlan | null;
  steps: StepResult[];
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  totalSteps: number;
  passedSteps: number;
  failedSteps: number;
  healedSteps: number
  errorMessage?: string;
  /** LLM-generated app-fix suggestion. Set only when scenario.status === 'failed' and an LLM provider was configured. */
  failureNarrative?: ScenarioFailureNarrative;
}

// Mirrors the shared LLM provider list. 'claude' is an alias kept for the UI;
// internally maps to 'anthropic'. We accept both for backwards-compat with
// requests that already used 'claude'.
export type AgentLLMProvider =
  | 'anthropic'
  | 'claude'
  | 'groq'
  | 'cerebras'
  | 'ollama'
  | 'openrouter'
  | 'deepseek'
  | 'gemini'
  | 'none';

export interface AgentLLMConfig {
  provider: AgentLLMProvider;
  apiKey?: string;
  model?: string;       // override default per provider
  baseUrl?: string;     // for ollama
}

export interface ScenarioConfig {
  goal: string;
  targetUrl: string;
  maxSteps?: number;        // safety cap (default 30)
  stepTimeoutMs?: number;   // (default 8000)
  allowHealing?: boolean;   // default true
  headless?: boolean;       // default true; set false to watch the browser
  /** Path to a Playwright storageState.json (from a seedAuth run) for pre-authenticated tests. */
  storageStatePath?: string;
  llm: AgentLLMConfig;
}

// Broadcast over WebSocket as the scenario runs.
export type ScenarioEvent =
  | { type: 'planning' }
  | { type: 'plan_ready'; plan: TestPlan }
  | { type: 'step_start'; step: TestPlanStep }
  | { type: 'step_end'; result: StepResult }
  | { type: 'healing'; stepIndex: number; reason: string }
  | { type: 'done'; summary: ScenarioRunSummary }
  | { type: 'error'; message: string };
