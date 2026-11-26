import { z } from 'zod';

export const EXPERIMENT_GROUPS = ['A', 'B', 'C'] as const;

const UsageLimitSchema = z.object({
  metric: z.string().trim().min(1).max(80),
  maximum: z.number().finite().positive(),
  enforcement: z.enum(['hard', 'between-calls', 'manual']),
});

const StagingSchema = z
  .object({
    dockerfile: z.string().min(1).max(512),
    smokeCommand: z.array(z.string().min(1).max(512)).min(1).max(16),
  })
  .strict()
  .superRefine((staging, context) => {
    const path = staging.dockerfile;
    if (
      path.startsWith('/') ||
      path.includes('\\') ||
      path
        .split('/')
        .some((part) => part === '' || part === '.' || part === '..')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['dockerfile'],
        message: 'Staging Dockerfile must be a safe workspace-relative path',
      });
    }
    if (staging.smokeCommand.some((part) => part.includes('\0'))) {
      context.addIssue({
        code: 'custom',
        path: ['smokeCommand'],
        message: 'Staging command contains an invalid argument',
      });
    }
  });

const TaskSchema = z.object({
  taskId: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u),
  difficulty: z.string().trim().min(1).max(80),
  starterRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
  briefDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  staging: StagingSchema.optional(),
});

const DevelopmentCiSchema = z
  .object({
    provider: z.enum(['local-docker', 'github-actions']),
    pipelineVersion: z.literal('m3-ci-v1'),
    configurationDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

export const ExperimentManifestSchema = z
  .object({
    version: z.literal(1),
    studyId: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u),
    seed: z.string().min(1).max(256),
    repetitions: z.number().int().positive(),
    groups: z.array(z.enum(EXPERIMENT_GROUPS)),
    developmentCi: DevelopmentCiSchema,
    tasks: z.array(TaskSchema).min(1),
    limits: z.object({
      wallClockMs: z.number().int().positive(),
      usage: UsageLimitSchema,
    }),
  })
  .strict()
  .superRefine((manifest, context) => {
    if (
      manifest.groups.length !== EXPERIMENT_GROUPS.length ||
      EXPERIMENT_GROUPS.some((group) => !manifest.groups.includes(group))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['groups'],
        message: 'Manifest must include groups A, B, and C exactly once',
      });
    }

    const taskIds = new Set<string>();
    for (const [index, task] of manifest.tasks.entries()) {
      if (taskIds.has(task.taskId)) {
        context.addIssue({
          code: 'custom',
          path: ['tasks', index, 'taskId'],
          message: 'Task IDs must be unique',
        });
      }
      taskIds.add(task.taskId);
    }
  });

export type ExperimentManifest = Readonly<
  z.infer<typeof ExperimentManifestSchema>
>;
export type TaskStagingConfig = Readonly<z.infer<typeof StagingSchema>>;
export type DevelopmentCiConfig = Readonly<z.infer<typeof DevelopmentCiSchema>>;

export function developmentCiConfigDigest(config: DevelopmentCiConfig): string {
  return config.configurationDigest;
}

function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      freezeTree(child);
    }
  }
  return value;
}

/** Validate and detach a manifest from caller-owned mutable input. */
export function parseExperimentManifest(input: unknown): ExperimentManifest {
  const parsed = ExperimentManifestSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error('Invalid experiment manifest');
  }
  return freezeTree(parsed.data);
}
