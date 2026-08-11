// Drives a scenario: plan → for each step [ execute → heal? ] → done. Emits
// live events for the WebSocket route to stream, holds one ExecutorAgent per
// run (always cleaned up), and caps heal attempts so broken steps can't loop.
import { EventEmitter } from 'events';
import { logger } from '../../../../shared/lib/logger.js';
import type {
  ScenarioConfig,
  ScenarioRunSummary,
  ScenarioStatus,
  ScenarioEvent,
  StepResult,
  HealAttempt,
} from './types.js';
import { generateTestPlan } from './plannerAgent.js';
import { captureDomSnapshot } from './domSnapshot.js';
import { ExecutorAgent } from './executorAgent.js';
import { healStep } from './healerAgent.js';
import { generateScenarioFailureNarrative } from '../narrative.js';

const MAX_HEAL_ATTEMPTS_PER_STEP = 2;

export declare interface ScenarioOrchestrator {
  on(event: 'event', listener: (e: ScenarioEvent) => void): this;
  emit(event: 'event', e: ScenarioEvent): boolean;
}

export class ScenarioOrchestrator extends EventEmitter {
  private aborted = false;
  private executor: ExecutorAgent | null = null;

  abort(): void {
    this.aborted = true;
  }

  async run(runId: string, config: ScenarioConfig): Promise<ScenarioRunSummary> {
    const startedAt = Date.now();
    const maxSteps = config.maxSteps ?? 30;
    const allowHealing = config.allowHealing ?? true;

    const summary: ScenarioRunSummary = {
      runId,
      goal: config.goal,
      targetUrl: config.targetUrl,
      status: 'planning',
      plan: null,
      steps: [],
      startedAt,
      finishedAt: 0,
      durationMs: 0,
      totalSteps: 0,
      passedSteps: 0,
      failedSteps: 0,
      healedSteps: 0,
    };

    // Phase 1 — capture the DOM so the Planner gets accurate locators, then
    // plan. The snapshot is best-effort; the Planner can proceed without it.
    this.emitEvent({ type: 'planning' });

    const domSnapshot = await captureDomSnapshot(config.targetUrl).catch((err) => {
      logger.warn({ err, runId }, 'DOM snapshot skipped');
      return [];
    });

    try {
      summary.plan = await generateTestPlan(config.goal, config.targetUrl, config.llm, domSnapshot);
      this.emitEvent({ type: 'plan_ready', plan: summary.plan });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err, runId }, 'Planner failed');
      return this.finish(summary, 'error', message);
    }

    if (summary.plan.steps.length === 0) {
      return this.finish(summary, 'error', 'Planner returned no executable steps');
    }
    summary.totalSteps = summary.plan.steps.length;

    // Phase 2 — execute, healing failed steps where allowed.
    summary.status = 'running';
    this.executor = new ExecutorAgent({
      stepTimeoutMs: config.stepTimeoutMs,
      headless: config.headless ?? true,
      storageStatePath: config.storageStatePath,
    });

    try {
      await this.executor.start();

      const stepsToRun = summary.plan.steps.slice(0, maxSteps);
      for (const step of stepsToRun) {
        if (this.aborted) {
          return this.finish(summary, 'aborted', 'Aborted by user');
        }
        this.emitEvent({ type: 'step_start', step });

        let result = await this.executor.runStep(step);

        if (result.status === 'failed' && allowHealing && config.llm.provider !== 'none') {
          const healAttempts: HealAttempt[] = [];
          for (let attempt = 0; attempt < MAX_HEAL_ATTEMPTS_PER_STEP; attempt++) {
            if (this.aborted) break;
            this.emitEvent({ type: 'healing', stepIndex: step.index, reason: result.error ?? 'unknown' });

            const heal = await healStep(
              {
                step,
                failedAction: result.step.action,
                errorMessage: result.error ?? 'unknown',
                page: this.executor.getPage(),
              },
              config.llm,
            );
            healAttempts.push(heal);

            if (!heal.proposedAction || heal.ledToError) break;

            const retry = await this.executor.runStep(step, heal.proposedAction);
            if (retry.status === 'passed') {
              heal.succeeded = true;
              result = { ...retry, status: 'healed', healAttempts };
              break;
            }
            result = { ...retry, healAttempts };
          }
        }

        switch (result.status) {
          case 'passed':
            summary.passedSteps++;
            break;
          case 'healed':
            summary.healedSteps++;
            summary.passedSteps++;
            break;
          case 'failed':
            summary.failedSteps++;
            break;
        }

        summary.steps.push(result);
        this.emitEvent({ type: 'step_end', result });

        // A hard failure ends the run. Before returning, try for an app-fix
        // narrative — only claude/groq are wired up today; others skip silently.
        if (result.status === 'failed') {
          if (config.llm.provider === 'claude' || config.llm.provider === 'groq') {
            try {
              const narrative = await generateScenarioFailureNarrative(
                {
                  goal: config.goal,
                  failedStep: result,
                  healAttempts: result.healAttempts ?? [],
                },
                {
                  provider: config.llm.provider,
                  apiKey: config.llm.apiKey,
                  model: config.llm.model,
                },
              );
              if (narrative) summary.failureNarrative = narrative;
            } catch (err) {
              logger.warn({ err, runId }, 'Failure narrative generation threw');
            }
          }
          return this.finish(summary, 'failed');
        }
      }

      return this.finish(summary, 'passed');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err, runId }, 'Orchestrator unhandled error');
      return this.finish(summary, 'error', message);
    } finally {
      await this.executor?.dispose().catch(() => {});
      this.executor = null;
    }
  }

  private emitEvent(event: ScenarioEvent): void {
    try {
      this.emit('event', event);
    } catch (err) {
      logger.warn({ err }, 'Listener threw on scenario event');
    }
  }

  private finish(
    summary: ScenarioRunSummary,
    status: ScenarioStatus,
    errorMessage?: string,
  ): ScenarioRunSummary {
    summary.status = status;
    summary.finishedAt = Date.now();
    summary.durationMs = summary.finishedAt - summary.startedAt;
    if (errorMessage) summary.errorMessage = errorMessage;
    this.emitEvent({ type: 'done', summary });
    return summary;
  }
}
