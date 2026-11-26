import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  exists,
  matchesBundle,
  preserve,
  quarantineBundle,
  snapshot,
} from './evidence.js';
import {
  AppendEvent,
  Ledger,
  Run,
  Runs,
  Submission,
  nextGate,
} from './ledger.js';
import { parseDigest } from './schemas.js';
import type { ScheduledRun } from './experiment/schedule.js';
import {
  Gate,
  GATES,
  Status,
  SUBMITTABLE_STATUSES,
  TERMINAL_STATUSES,
} from './state.js';

export interface RunStatus {
  readonly task_id: string;
  readonly status: Status;
  readonly next_gate: Gate | null;
  readonly approvals: Record<string, string>;
}

function requiredRun(runs: Runs, runId: string): Run {
  const run = runs.get(runId);
  if (!run) {
    throw new Error(`Unknown run: ${runId}`);
  }
  return run;
}

export class Workflow {
  constructor(private readonly ledger: Ledger) {}

  async create(taskId: string): Promise<string> {
    const runId = randomUUID().replaceAll('-', '');
    await this.ledger.transaction(async (_runs, append) => {
      await append({ action: 'create', runId, task_id: taskId });
    });
    return runId;
  }

  async start(runId: string): Promise<void> {
    await this.ledger.transaction(async (runs, append) => {
      const run = requiredRun(runs, runId);
      await this.checkEvidence(runId, run, append);
      await append({ action: 'start', runId });
    });
  }

  async status(runId: string): Promise<RunStatus> {
    return this.ledger.transaction(async (runs, append) => {
      const run = requiredRun(runs, runId);
      await this.checkEvidence(runId, run, append);
      const current = requiredRun(runs, runId);
      const approvals: Record<string, string> = {};
      for (const [gate, approval] of current.approvals) {
        approvals[gate] = approval.digest;
      }
      return {
        task_id: current.taskId,
        status: current.status,
        next_gate: nextGate(current),
        approvals,
      };
    });
  }

  async submit(runId: string, gate: Gate): Promise<string> {
    return this.ledger.transaction(async (runs, append) => {
      const run = requiredRun(runs, runId);
      await this.checkEvidence(runId, run, append);
      if (gate !== nextGate(run) || !SUBMITTABLE_STATUSES.has(run.status)) {
        throw new Error(`Cannot submit ${gate} while run is ${run.status}`);
      }
      const source = join(runId, gate);
      const archive = 'evidence';
      const digest = await snapshot(
        this.ledger.nativeRoot,
        source,
        gate,
        this.ledger.root,
      );
      if (!(await exists(this.ledger.nativeRoot, join(archive, digest)))) {
        for (const [otherId, otherRun] of runs) {
          await this.checkEvidence(otherId, otherRun, append, digest);
        }
      }
      await preserve(
        this.ledger.nativeRoot,
        source,
        archive,
        gate,
        digest,
        this.ledger.root,
      );
      await append({ action: 'submit', runId, phase: gate, digest });
      return digest;
    });
  }

  async permit(runId: string, gate: Gate): Promise<string> {
    return this.ledger.transaction(
      async (runs, append) => {
        const run = requiredRun(runs, runId);
        await this.checkEvidence(runId, run, append);
        const current = requiredRun(runs, runId);
        const approval = current.approvals.get(gate);
        if (TERMINAL_STATUSES.has(current.status) || !approval) {
          throw new Error(`No current authorization for ${gate}`);
        }
        return approval.digest;
      },
      { requireDurable: true },
    );
  }

  /**
   * Validate the current Group C inception approval and perform only the
   * bounded worker handoff while the ledger lock remains held. The callback
   * must return once the worker's access boundary is established, not after
   * the worker's task completes.
   */
  async withInceptionApproval<T>(
    runId: string,
    scheduledRun: ScheduledRun,
    handoff: (digest: string) => Promise<T>,
  ): Promise<T> {
    if (scheduledRun.group !== 'C') {
      throw new Error(
        'Inception approval requires a matching Group C scheduled task',
      );
    }
    return this.ledger.transaction(
      async (runs, append) => {
        let run = requiredRun(runs, runId);
        if (run.taskId !== scheduledRun.taskId) {
          throw new Error(
            'Inception approval requires a matching Group C scheduled task',
          );
        }
        await this.checkEvidence(runId, run, append);
        run = requiredRun(runs, runId);
        const approval = run.approvals.get('inception');
        if (TERMINAL_STATUSES.has(run.status) || !approval) {
          throw new Error('No current inception approval');
        }
        return handoff(approval.digest);
      },
      { requireDurable: true },
    );
  }

  /** Validate Group C's current release approval before final staging. */
  async withReleaseApproval<T>(
    runId: string,
    scheduledRun: ScheduledRun,
    handoff: (digest: string) => Promise<T>,
  ): Promise<T> {
    if (scheduledRun.group !== 'C') {
      throw new Error(
        'Release approval requires a matching Group C scheduled task',
      );
    }
    return this.ledger.transaction(
      async (runs, append) => {
        let run = requiredRun(runs, runId);
        if (run.taskId !== scheduledRun.taskId) {
          throw new Error(
            'Release approval requires a matching Group C scheduled task',
          );
        }
        await this.checkEvidence(runId, run, append);
        run = requiredRun(runs, runId);
        const approval = run.approvals.get('release');
        if (TERMINAL_STATUSES.has(run.status) || !approval) {
          throw new Error('No current release approval');
        }
        return handoff(approval.digest);
      },
      { requireDurable: true },
    );
  }

  async pendingDecision(
    runId: string,
    gate: Gate,
  ): Promise<{ taskId: string; submission: Submission; path: string }> {
    return this.ledger.transaction(async (runs, append) => {
      const run = requiredRun(runs, runId);
      await this.checkEvidence(runId, run, append);
      const current = requiredRun(runs, runId);
      const submission = current.pending;
      if (!submission || submission.gate !== gate) {
        throw new Error(`No current submission for ${gate}`);
      }
      return {
        taskId: current.taskId,
        submission,
        path: join(
          this.ledger.root,
          this.evidencePath(runId, submission, submission.archived),
        ),
      };
    });
  }

  async decide(
    runId: string,
    gate: Gate,
    digest: string,
    submissionId: number,
    decision: 'approve' | 'rework' | 'reject',
    comments: string,
    approver: string,
  ): Promise<void> {
    await this.ledger.transaction(async (runs, append) => {
      const run = requiredRun(runs, runId);
      await this.checkEvidence(runId, run, append);
      await append({
        action: 'decide',
        runId,
        phase: gate,
        digest,
        decision,
        submission_id: submissionId,
        comments,
        approver,
      });
    });
  }

  async finish(runId: string): Promise<void> {
    await this.runEvent({ action: 'finish', runId });
  }

  async fail(runId: string, reason: string): Promise<void> {
    await this.runEvent({ action: 'fail', runId, comments: reason });
  }

  async exhaust(runId: string, reason: string): Promise<void> {
    await this.runEvent({ action: 'exhaust', runId, comments: reason });
  }

  async quarantine(digestInput: string): Promise<string> {
    const digest = parseDigest(digestInput);
    const archive = 'evidence';
    const bundle = join(archive, digest);
    return this.ledger.transaction(async (runs, append) => {
      if (!(await exists(this.ledger.nativeRoot, bundle))) {
        throw new Error('No archive exists for that digest');
      }
      for (const gate of GATES) {
        if (
          await matchesBundle(
            this.ledger.nativeRoot,
            bundle,
            gate,
            digest,
            this.ledger.root,
          )
        ) {
          throw new Error('Archive matches its digest');
        }
      }
      for (const [runId, run] of runs) {
        await this.checkEvidence(runId, run, append, digest);
      }
      const quarantined = await quarantineBundle(
        this.ledger.nativeRoot,
        archive,
        digest,
        this.ledger.root,
      );
      return join(this.ledger.root, quarantined);
    });
  }

  private async runEvent(
    event:
      | { action: 'finish'; runId: string }
      | { action: 'fail' | 'exhaust'; runId: string; comments: string },
  ): Promise<void> {
    await this.ledger.transaction(async (runs, append) => {
      const run = requiredRun(runs, event.runId);
      await this.checkEvidence(event.runId, run, append);
      await append(event);
    });
  }

  private evidencePath(
    runId: string,
    submission: Submission,
    archived: boolean | null,
  ): string {
    if (archived) {
      return join('evidence', submission.digest);
    }
    return join(runId, submission.gate);
  }

  private async checkEvidence(
    runId: string,
    run: Run,
    append: AppendEvent,
    archiveDigest?: string,
  ): Promise<void> {
    if (TERMINAL_STATUSES.has(run.status)) {
      return;
    }
    const submissions = [...run.approvals.values()];
    if (run.pending) {
      submissions.push(run.pending);
    }
    for (const submission of submissions) {
      const { gate, digest } = submission;
      if (
        archiveDigest !== undefined &&
        (!submission.archived || digest !== archiveDigest)
      ) {
        continue;
      }
      const active = this.evidencePath(runId, submission, false);
      const archived = this.evidencePath(runId, submission, true);
      if (
        submission.archived === null ||
        !(await matchesBundle(
          this.ledger.nativeRoot,
          active,
          gate,
          digest,
          this.ledger.root,
        )) ||
        (submission.archived &&
          !(await matchesBundle(
            this.ledger.nativeRoot,
            archived,
            gate,
            digest,
            this.ledger.root,
          )))
      ) {
        await append({
          action: 'invalidate',
          runId,
          phase: gate,
          digest,
          comments:
            'Gate evidence changed, became unavailable, or has unconfirmed provenance',
        });
        return;
      }
    }
  }
}
