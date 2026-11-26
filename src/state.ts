/** The workflow vocabulary is intentionally small and explicit. */
export const Status = {
  Pending: 'pending',
  InProgress: 'in progress',
  AwaitingApproval: 'awaiting approval',
  Approved: 'approved',
  ReworkRequired: 'rework required',
  Rejected: 'rejected',
  Completed: 'completed',
  Failed: 'failed',
  BudgetExhausted: 'budget exhausted',
} as const;

export type Status = (typeof Status)[keyof typeof Status];

export const GATES = ['inception', 'construction', 'release'] as const;
export type Gate = (typeof GATES)[number];

export const TERMINAL_STATUSES: ReadonlySet<Status> = new Set([
  Status.Rejected,
  Status.Completed,
  Status.Failed,
  Status.BudgetExhausted,
]);

export const SUBMITTABLE_STATUSES: ReadonlySet<Status> = new Set([
  Status.InProgress,
  Status.Approved,
  Status.ReworkRequired,
]);
