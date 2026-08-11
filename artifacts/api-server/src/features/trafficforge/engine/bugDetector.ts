// Detects concurrency and consistency bugs from the agent event stream using
// vector clocks (causal concurrency), Lamport timestamps (ordering), Welch's
// t-test + MAD outliers (latency anomalies), and Bayesian compounding for the
// confidence scores. Each detector returns DetectedBug objects.
import type { DetectedBug, DetectorContext, PatternMatcher, BugEvidence } from '../types/bug.js';
import type { AgentEvent } from './agentExecutor.js';
import { VectorClock, lamportTimestamp } from './algorithms/vectorClock.js';
import {
  compoundEvidence,
  featureToLikelihood,
  type BugTypeKey,
  type EvidenceLikelihood,
} from './algorithms/bayesian.js';
import { describe, welchTTest, findOutliers } from './algorithms/statistics.js';

export class BugDetectorError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'BugDetectorError';
  }
}

type EnrichedEvent = Omit<AgentEvent, 'vectorClock' | 'lamport' | 'agentId'> & {
  agentId: string;
  vectorClock: VectorClock;
  lamport: number;
};

// Replace the live VectorClock with a plain snapshot before handing it out.
function toAgentEvent(e: EnrichedEvent): AgentEvent {
  const { vectorClock, ...rest } = e;
  return { ...rest, vectorClock: vectorClock.snapshot() };
}

export class BugDetector {
  private patterns: PatternMatcher[] = [];

  registerPattern(pattern: PatternMatcher): this {
    this.patterns.push(pattern);
    return this;
  }

  // Runs every detector plus any registered patterns, then dedupes bugs that
  // multiple detectors flagged for the same type+target.
  detectAll(ctx: DetectorContext): DetectedBug[] {
    const enriched = this.enrichWithClocks(ctx.events);

    const bugs: DetectedBug[] = [
      ...this.detectRaceConditions(enriched, ctx),
      ...this.detectOrderViolations(enriched, ctx),
      ...this.detectPersistenceIssues(enriched, ctx),
      ...this.detectSyncFailures(enriched, ctx),
      ...this.detectDataInconsistencies(enriched, ctx),
      ...this.detectVisibilityFailures(enriched, ctx),
    ];

    for (const pattern of this.patterns) {
      try {
        bugs.push(...pattern.detect(ctx));
      } catch (err) {
        // Patterns are external; don't let one failing pattern kill the run.
        console.error(`Pattern ${pattern.name} failed:`, err);
      }
    }

    return this.deduplicateBugs(bugs);
  }

  // Each agent gets its own logical clock. Agents act independently, so their
  // events stay concurrent by vector clock — except a verify (read) merges in
  // the target's last-writer clock, modeling "this agent observed that write".
  private enrichWithClocks(events: AgentEvent[]): EnrichedEvent[] {
    if (events.length === 0) return [];

    const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);

    const agentClocks = new Map<string, VectorClock>();
    const targetWriterClocks = new Map<string, VectorClock>();

    const result: EnrichedEvent[] = [];

    for (const event of sorted) {
      const agentId = event.agentId ?? this.inferAgentId(event);
      const target = this.eventTarget(event);

      let clock = agentClocks.get(agentId);
      if (!clock) {
        clock = new VectorClock();
        agentClocks.set(agentId, clock);
      }

      if (event.action.type === 'verify') {
        const writerClock = targetWriterClocks.get(target);
        if (writerClock) clock.merge(writerClock);
      }

      clock.tick(agentId);

      if (this.isWriteAction(event)) {
        targetWriterClocks.set(target, clock.clone());
      }

      result.push({
        ...event,
        agentId,
        vectorClock: clock.clone(),
        lamport: lamportTimestamp(clock, agentId),
      });
    }
    return result;
  }

  private inferAgentId(event: AgentEvent): string {
    return event.agentId ?? `agent-${Math.floor(event.timestamp / 1000)}`;
  }

  private eventTarget(event: AgentEvent | EnrichedEvent): string {
    return event.action.selector ?? event.action.url ?? `${event.action.type}:unknown`;
  }

  // Two writes to the same target are a race when their vector clocks are
  // concurrent (neither happened-before the other).
  private detectRaceConditions(events: EnrichedEvent[], ctx: DetectorContext): DetectedBug[] {
    const bugs: DetectedBug[] = [];
    const writes = events.filter((e) => this.isWriteAction(e));

    const writesByTarget = new Map<string, EnrichedEvent[]>();
    for (const e of writes) {
      const target = this.eventTarget(e);
      if (!writesByTarget.has(target)) writesByTarget.set(target, []);
      writesByTarget.get(target)!.push(e);
    }

    for (const [target, group] of writesByTarget) {
      if (group.length < 2) continue;

      const concurrentPairs: Array<[EnrichedEvent, EnrichedEvent]> = [];
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          if (group[i].agentId === group[j].agentId) continue;
          if (group[i].vectorClock.isConcurrentWith(group[j].vectorClock)) {
            concurrentPairs.push([group[i], group[j]]);
          }
        }
      }

      if (concurrentPairs.length === 0) continue;

      const evidenceList: EvidenceLikelihood[] = [
        featureToLikelihood(concurrentPairs.length, 1, 0.1),
        featureToLikelihood(group.filter((e) => e.result === 'failed').length, 0.1, 0.05),
      ];
      const confidence = compoundEvidence('race_condition', evidenceList);

      const evidence: BugEvidence[] = concurrentPairs.slice(0, 3).map(([a, b]) => ({
        type: 'event' as const,
        description: `Concurrent writes from ${a.agentId} and ${b.agentId} to ${target} (vector clocks: [${formatClock(a.vectorClock)}] vs [${formatClock(b.vectorClock)}])`,
        events: [toAgentEvent(a), toAgentEvent(b)],
        timestamp: Math.min(a.timestamp, b.timestamp),
      }));

      bugs.push({
        id: `race-${hashTarget(target)}-${Date.now()}`,
        type: 'race_condition',
        severity: confidence > 0.8 ? 'high' : confidence > 0.5 ? 'medium' : 'low',
        title: `Race condition on ${truncate(target, 40)}`,
        description: `${concurrentPairs.length} concurrent write pair${concurrentPairs.length !== 1 ? 's' : ''} detected via vector clock analysis (${concurrentPairs.length}/${(group.length * (group.length - 1)) / 2} pairs concurrent)`,
        evidence,
        confidence,
        appType: ctx.appType,
        detectedAt: Date.now(),
      });
    }
    return bugs;
  }

  // When wall-clock order disagrees with Lamport order, events were sequenced
  // by client clock rather than a server-side sequence — a skew-driven bug.
  private detectOrderViolations(events: EnrichedEvent[], ctx: DetectorContext): DetectedBug[] {
    if (events.length < 5) return [];

    const bugs: DetectedBug[] = [];

    const sortedByTime = [...events].sort((a, b) => a.timestamp - b.timestamp);
    let inversions = 0;
    const samples: EnrichedEvent[] = [];

    for (let i = 1; i < sortedByTime.length; i++) {
      const prev = sortedByTime[i - 1];
      const curr = sortedByTime[i];
      if (prev.lamport > curr.lamport && prev.agentId !== curr.agentId) {
        inversions++;
        if (samples.length < 3) samples.push(curr);
      }
    }

    if (inversions === 0) return [];

    const inversionRate = inversions / (sortedByTime.length - 1);
    const confidence = compoundEvidence('order_violation', [
      featureToLikelihood(inversionRate, 0.05, 0.02),
      featureToLikelihood(inversions, 3, 0.05),
    ]);

    if (confidence < 0.4) return [];

    bugs.push({
      id: `order-${Date.now()}`,
      type: 'order_violation',
      severity: confidence > 0.75 ? 'high' : 'medium',
      title: 'Causal ordering violation detected',
      description: `${inversions} timestamp/Lamport inversions (${(inversionRate * 100).toFixed(1)}% of adjacent pairs). Suggests events ordered by client clock instead of server-side sequence.`,
      evidence: samples.map((e) => ({
        type: 'timing' as const,
        description: `Event from ${e.agentId} at ${e.timestamp}ms had Lamport=${e.lamport} (out of order)`,
        events: [toAgentEvent(e)],
        timestamp: e.timestamp,
      })),
      confidence,
      appType: ctx.appType,
      detectedAt: Date.now(),
    });

    return bugs;
  }

  private detectPersistenceIssues(events: EnrichedEvent[], ctx: DetectorContext): DetectedBug[] {
    const writes = events.filter((e) => this.isWriteAction(e));
    if (writes.length === 0) return [];

    const failures = writes.filter((e) => e.result === 'failed');
    if (failures.length === 0) return [];

    const failureRate = failures.length / writes.length;
    const confidence = compoundEvidence('persistence_failure', [
      featureToLikelihood(failureRate, 0.05, 0.02),
      featureToLikelihood(failures.length, 3, 0.05),
    ]);

    if (confidence < 0.45) return [];

    return [
      {
        id: `persist-${Date.now()}`,
        type: 'persistence_failure',
        severity: failureRate > 0.2 ? 'high' : confidence > 0.7 ? 'medium' : 'low',
        title: 'Persistence failures under load',
        description: `${failures.length}/${writes.length} writes failed (${(failureRate * 100).toFixed(1)}%). P(real bug | evidence) = ${(confidence * 100).toFixed(0)}%.`,
        evidence: failures.slice(0, 5).map((e) => ({
          type: 'event' as const,
          description: e.errorMessage ?? 'Write failed without error message',
          events: [toAgentEvent(e)],
          timestamp: e.timestamp,
        })),
        confidence,
        appType: ctx.appType,
        detectedAt: Date.now(),
      },
    ];
  }

  // Splits the run in half and uses Welch's t-test: a significantly slower
  // second half means real-time sync is falling behind the write rate.
  private detectSyncFailures(events: EnrichedEvent[], ctx: DetectorContext): DetectedBug[] {
    if (ctx.agentCount < 2 || events.length < 10) return [];

    const bugs: DetectedBug[] = [];

    const sortedByTime = [...events].sort((a, b) => a.timestamp - b.timestamp);
    const half = Math.floor(sortedByTime.length / 2);
    const firstDurations = sortedByTime.slice(0, half).map((e) => e.duration);
    const secondDurations = sortedByTime.slice(half).map((e) => e.duration);

    const tTest = welchTTest(firstDurations, secondDurations);
    const firstStats = describe(firstDurations);
    const secondStats = describe(secondDurations);

    // One-sided: only flag when the second half is the slower one.
    const meanRatio = secondStats.mean / Math.max(1, firstStats.mean);
    if (tTest.significant && meanRatio > 1.3) {
      const confidence = compoundEvidence('realtime_sync_failure', [
        featureToLikelihood(meanRatio, 1.5, 0.1),
        featureToLikelihood(1 - tTest.pValue, 0.95, 0.5),
      ]);

      bugs.push({
        id: `sync-${Date.now()}`,
        type: 'realtime_sync_failure',
        severity: meanRatio > 2 ? 'high' : 'medium',
        title: 'Real-time sync degrading under load',
        description: `Second half of test is ${meanRatio.toFixed(2)}× slower than first half (Welch's t=${tTest.t.toFixed(2)}, p=${tTest.pValue.toFixed(4)}). Real-time channels are not keeping up with writes.`,
        evidence: [
          {
            type: 'timing' as const,
            description: `First half: mean=${firstStats.mean.toFixed(0)}ms, p95=${firstStats.p95.toFixed(0)}ms (n=${firstStats.count})`,
            timestamp: firstDurations.length > 0 ? sortedByTime[0].timestamp : Date.now(),
          },
          {
            type: 'timing' as const,
            description: `Second half: mean=${secondStats.mean.toFixed(0)}ms, p95=${secondStats.p95.toFixed(0)}ms (n=${secondStats.count})`,
            timestamp: sortedByTime[sortedByTime.length - 1]?.timestamp ?? Date.now(),
          },
        ],
        confidence,
        appType: ctx.appType,
        detectedAt: Date.now(),
      });
    }

    const allDurations = events.map((e) => e.duration);
    const outlierIndices = findOutliers(allDurations, 3.5);
    if (outlierIndices.length > Math.max(3, events.length * 0.05)) {
      const stats = describe(allDurations);
      const outliers = outlierIndices.map((i) => events[i]);
      const confidence = compoundEvidence('realtime_sync_failure', [
        featureToLikelihood(outlierIndices.length / events.length, 0.05, 0.02),
      ]);

      bugs.push({
        id: `outliers-${Date.now()}`,
        type: 'realtime_sync_failure',
        severity: outlierIndices.length > events.length * 0.15 ? 'high' : 'medium',
        title: 'Anomalous latency outliers',
        description: `${outlierIndices.length} events have latency >3.5σ above median (modified z-score). Median=${stats.median.toFixed(0)}ms but max=${stats.max.toFixed(0)}ms.`,
        evidence: outliers.slice(0, 3).map((e) => ({
          type: 'timing' as const,
          description: `Action '${e.action.type}' on ${e.agentId} took ${e.duration.toFixed(0)}ms (median ${stats.median.toFixed(0)}ms)`,
          events: [toAgentEvent(e)],
          timestamp: e.timestamp,
        })),
        confidence,
        appType: ctx.appType,
        detectedAt: Date.now(),
      });
    }

    return bugs;
  }

  // Clusters failures by normalized error text; a recurring pattern points to
  // diverging replica state or stale cache reads.
  private detectDataInconsistencies(events: EnrichedEvent[], ctx: DetectorContext): DetectedBug[] {
    const bugs: DetectedBug[] = [];
    const errorGroups = new Map<string, EnrichedEvent[]>();

    for (const e of events) {
      if (e.result !== 'failed' || !e.errorMessage) continue;
      const normalized = normalizeError(e.errorMessage);
      if (!errorGroups.has(normalized)) errorGroups.set(normalized, []);
      errorGroups.get(normalized)!.push(e);
    }

    for (const [errorPattern, group] of errorGroups) {
      if (group.length < 3) continue;

      // Errors piling up on few agents (a hot spot) raise confidence.
      const agentSet = new Set(group.map((e) => e.agentId));
      const agentConcentration = group.length / Math.max(1, agentSet.size);

      const confidence = compoundEvidence('data_inconsistency', [
        featureToLikelihood(group.length, 5, 0.1),
        featureToLikelihood(agentConcentration, 2, 0.05),
      ]);

      if (confidence < 0.4) continue;

      bugs.push({
        id: `inconsist-${hashTarget(errorPattern)}-${Date.now()}`,
        type: 'data_inconsistency',
        severity: confidence > 0.7 ? 'high' : 'medium',
        title: `Recurring error pattern: ${truncate(errorPattern, 60)}`,
        description: `${group.length} occurrences across ${agentSet.size} agent${agentSet.size !== 1 ? 's' : ''}. Pattern suggests state diverging across replicas or stale cache reads.`,
        evidence: group.slice(0, 3).map((e) => ({
          type: 'event' as const,
          description: e.errorMessage ?? errorPattern,
          events: [toAgentEvent(e)],
          timestamp: e.timestamp,
        })),
        confidence,
        appType: ctx.appType,
        detectedAt: Date.now(),
      });
    }

    return bugs;
  }

  // Agent A writes, agent B verifies the same target shortly after and fails:
  // B isn't seeing A's write, so updates aren't propagating across sessions.
  private detectVisibilityFailures(events: EnrichedEvent[], ctx: DetectorContext): DetectedBug[] {
    if (ctx.agentCount < 2) return [];

    const writes = events.filter((e) => this.isWriteAction(e) && e.result === 'success');
    const verifies = events.filter((e) => e.action.type === 'verify');

    if (writes.length === 0 || verifies.length === 0) return [];

    const failedVerifies = verifies.filter((e) => e.result === 'failed');
    if (failedVerifies.length === 0) return [];

    let crossAgentFailures = 0;
    const evidence: EnrichedEvent[] = [];
    for (const verify of failedVerifies) {
      const precedingWrites = writes.filter(
        (w) =>
          w.timestamp < verify.timestamp &&
          w.agentId !== verify.agentId &&
          verify.timestamp - w.timestamp < 5000,
      );
      if (precedingWrites.length > 0) {
        crossAgentFailures++;
        if (evidence.length < 3) evidence.push(verify);
      }
    }

    if (crossAgentFailures === 0) return [];

    const confidence = compoundEvidence('visibility_failure', [
      featureToLikelihood(crossAgentFailures, 2, 0.05),
      featureToLikelihood(crossAgentFailures / Math.max(1, failedVerifies.length), 0.5, 0.1),
    ]);

    if (confidence < 0.45) return [];

    return [
      {
        id: `visibility-${Date.now()}`,
        type: 'visibility_failure',
        severity: confidence > 0.75 ? 'high' : 'medium',
        title: 'Cross-agent visibility failure',
        description: `${crossAgentFailures} verify operations failed despite a preceding successful write from a different agent. Updates not propagating across sessions.`,
        evidence: evidence.map((e) => ({
          type: 'event' as const,
          description: `Verify failed for ${e.agentId} after write from another agent`,
          events: [toAgentEvent(e)],
          timestamp: e.timestamp,
        })),
        confidence,
        appType: ctx.appType,
        detectedAt: Date.now(),
      },
    ];
  }

  private isWriteAction(event: AgentEvent | EnrichedEvent): boolean {
    return event.action.type === 'fill' || event.action.type === 'click';
  }

  // When detectors agree on the same bug, keep the higher-confidence one.
  private deduplicateBugs(bugs: DetectedBug[]): DetectedBug[] {
    const byKey = new Map<string, DetectedBug>();
    for (const bug of bugs) {
      const key = `${bug.type}:${bug.title.slice(0, 30)}`;
      const existing = byKey.get(key);
      if (!existing || existing.confidence < bug.confidence) {
        byKey.set(key, bug);
      }
    }
    const order = { high: 0, medium: 1, low: 2 };
    return Array.from(byKey.values()).sort((a, b) => {
      const s = order[a.severity] - order[b.severity];
      if (s !== 0) return s;
      return b.confidence - a.confidence;
    });
  }
}

function formatClock(clock: VectorClock): string {
  const snap = clock.snapshot();
  return Object.entries(snap)
    .map(([k, v]) => `${k}:${v}`)
    .join(',');
}

function hashTarget(target: string): string {
  // FNV-1a hash — short, deterministic, no crypto overhead
  let h = 0x811c9dc5;
  for (let i = 0; i < target.length; i++) {
    h ^= target.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

function normalizeError(message: string): string {
  // Strip volatile parts (timestamps, IDs, line numbers)
  return message
    .replace(/\d{10,}/g, '<TS>')
    .replace(/[a-f0-9]{8,}/gi, '<ID>')
    .replace(/:\d+:\d+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}
