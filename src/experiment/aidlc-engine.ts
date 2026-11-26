import type { Workflow } from '../workflow.js';
import type { GroupCScheduledRun, ScheduledRun } from './schedule.js';

export type { GroupCScheduledRun } from './schedule.js';

function isGroupC(run: ScheduledRun): run is GroupCScheduledRun {
  return run.group === 'C';
}

/** Group C-only adapter; the neutral experiment controller does not import it. */
export class GroupCAiDlcEngine {
  private constructor(
    private readonly workflow: Workflow,
    private readonly run: GroupCScheduledRun,
  ) {}

  static forScheduledRun(
    workflow: Workflow,
    run: ScheduledRun,
  ): GroupCAiDlcEngine {
    if (!isGroupC(run)) {
      throw new Error('AI-DLC workflow is available only to Group C');
    }
    return new GroupCAiDlcEngine(workflow, run);
  }

  /** Keep approval validation and the bounded handoff under the ledger lock. */
  withCurrentInceptionApproval<T>(
    workflowRunId: string,
    handoff: (digest: string) => Promise<T>,
  ): Promise<T> {
    return this.workflow.withInceptionApproval(
      workflowRunId,
      this.run,
      handoff,
    );
  }

  /** Keep the final staging handoff under the current Group C release gate. */
  withCurrentReleaseApproval<T>(
    workflowRunId: string,
    handoff: (digest: string) => Promise<T>,
  ): Promise<T> {
    return this.workflow.withReleaseApproval(workflowRunId, this.run, handoff);
  }
}
