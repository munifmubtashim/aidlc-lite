import { z } from 'zod';
import { createHash } from 'node:crypto';

export const CI_PIPELINE_VERSION = 'm3-ci-v1';

export const CandidateFileSchema = z
  .object({
    path: z.string().min(1).max(512),
    mode: z.enum(['100644', '100755']),
    contentBase64: z.string().max(8 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

export const CandidateSnapshotSchema = z
  .object({
    version: z.literal(1),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    totalBytes: z
      .number()
      .int()
      .nonnegative()
      .max(64 * 1024 * 1024),
    files: z.array(CandidateFileSchema).max(20_000),
  })
  .strict()
  .superRefine((snapshot, context) => {
    let totalBytes = 0;
    const paths = new Set<string>();
    for (const [index, file] of snapshot.files.entries()) {
      const segments = file.path.split('/');
      if (
        file.path.includes('\\') ||
        file.path.startsWith('/') ||
        segments.some((part) =>
          [
            '',
            '.',
            '..',
            '.git',
            '.adlc',
            '.experiment-ci',
            '.aidlc-ci-cache',
          ].includes(part),
        ) ||
        file.path === '.experiment-ci-request.json' ||
        paths.has(file.path)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['files', index, 'path'],
          message: 'Candidate path is invalid, reserved, or duplicated',
        });
        continue;
      }
      paths.add(file.path);
      const bytes = Buffer.from(file.contentBase64, 'base64');
      if (
        bytes.toString('base64') !== file.contentBase64 ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      ) {
        context.addIssue({
          code: 'custom',
          path: ['files', index],
          message: 'Candidate content encoding or hash is invalid',
        });
      }
      totalBytes += bytes.length;
    }
    if (totalBytes !== snapshot.totalBytes) {
      context.addIssue({
        code: 'custom',
        path: ['totalBytes'],
        message: 'Candidate byte count does not match its files',
      });
    }
  });

export const WorkerCiRequestSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().uuid(),
    sequence: z.number().int().positive().max(257),
  })
  .strict();

export const CiFeedbackSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().uuid(),
    sequence: z.number().int().positive(),
    attempt: z.number().int().positive().max(257),
    pipelineVersion: z.literal(CI_PIPELINE_VERSION),
    status: z.enum([
      'passed',
      'failed',
      'cancelled',
      'timed-out',
      'unavailable',
    ]),
    candidateDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    message: z.string().max(4_000),
    checkUrl: z.string().url().optional(),
    queuedMs: z.number().finite().nonnegative().nullable(),
    executionMs: z.number().finite().nonnegative().nullable(),
    receivedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type CandidateFile = Readonly<z.infer<typeof CandidateFileSchema>>;
export type CandidateSnapshot = Readonly<
  z.infer<typeof CandidateSnapshotSchema>
>;
export type WorkerCiRequest = Readonly<z.infer<typeof WorkerCiRequestSchema>>;
export type CiFeedback = Readonly<z.infer<typeof CiFeedbackSchema>>;

export interface CiExecutionRequest {
  readonly runId: string;
  readonly taskId: string;
  readonly sequence: number;
  /** Bounded per-run CI request attempt; stable when resuming the same request. */
  readonly attempt: number;
  readonly pipelineVersion: typeof CI_PIPELINE_VERSION;
  readonly parentSha: string;
  readonly timeoutMs: number;
  readonly snapshot: CandidateSnapshot;
}

export interface CiExecutionResult {
  readonly status:
    'passed' | 'failed' | 'cancelled' | 'timed-out' | 'unavailable';
  readonly candidateSha: string | null;
  readonly candidateDigest: string;
  readonly attempt: number;
  readonly pipelineVersion: typeof CI_PIPELINE_VERSION;
  readonly remoteAttempt: number | null;
  readonly workflowRunId: number | null;
  readonly workflowRevision: string | null;
  readonly runnerName?: string | null;
  readonly checkUrl?: string;
  readonly queuedMs: number | null;
  readonly executionMs: number | null;
  /** Local provider cleanup result; absent for remote providers. */
  readonly cleanupSucceeded?: boolean;
  readonly message: string;
}

export const CiExecutionResultSchema = z
  .object({
    status: z.enum([
      'passed',
      'failed',
      'cancelled',
      'timed-out',
      'unavailable',
    ]),
    candidateSha: z
      .string()
      .regex(/^[a-f0-9]{40}$/u)
      .nullable(),
    candidateDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    attempt: z.number().int().positive().max(257),
    pipelineVersion: z.literal(CI_PIPELINE_VERSION),
    remoteAttempt: z.number().int().positive().nullable(),
    workflowRunId: z.number().int().positive().nullable(),
    workflowRevision: z
      .string()
      .regex(/^[a-f0-9]{40}$/u)
      .nullable(),
    runnerName: z.string().max(200).nullable().optional(),
    checkUrl: z.string().url().optional(),
    queuedMs: z.number().finite().nonnegative().nullable(),
    executionMs: z.number().finite().nonnegative().nullable(),
    cleanupSucceeded: z.boolean().optional(),
    message: z.string().max(4_000),
  })
  .strict();

export interface DevelopmentCiBroker {
  readonly ready: boolean;
  readonly configurationDigest?: string;
  execute(
    request: CiExecutionRequest,
    onState?: (state: CiExecutionState) => Promise<void> | void,
  ): Promise<CiExecutionResult>;
}

export interface CiExecutionState {
  readonly status: 'queued' | 'running';
  readonly workflowRunId: number | null;
  readonly workflowRevision: string | null;
  readonly queuedMs: number | null;
}
