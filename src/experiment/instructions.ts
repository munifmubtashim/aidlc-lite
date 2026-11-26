import { z } from 'zod';
import { EXPERIMENT_GROUPS } from './manifest.js';

export const ExperimentGroupSchema = z.enum(EXPERIMENT_GROUPS);
export type ExperimentGroup = z.infer<typeof ExperimentGroupSchema>;

export interface GroupInstructions {
  readonly version: 1;
  readonly group: ExperimentGroup;
  readonly workflow: 'prompt-driven' | 'aidlc-lite';
  readonly developmentCiAssigned: boolean;
  readonly content: string;
}

const GROUP_INSTRUCTIONS: Readonly<Record<ExperimentGroup, GroupInstructions>> =
  Object.freeze({
    A: Object.freeze({
      version: 1,
      group: 'A',
      workflow: 'prompt-driven',
      developmentCiAssigned: false,
      content:
        'Use ordinary prompt-driven development with informal planning, local inspection, testing, and corrections. Development CI/CD is not assigned to this group.',
    }),
    B: Object.freeze({
      version: 1,
      group: 'B',
      workflow: 'prompt-driven',
      developmentCiAssigned: true,
      content:
        'Use ordinary prompt-driven development with informal planning, local inspection, testing, and corrections. This group uses the shared CI integration contract. Submit candidate checkpoints through the run-scoped CI request file and read only the matching report from the provided feedback file. Never seek CI credentials or another run’s output.',
    }),
    C: Object.freeze({
      version: 1,
      group: 'C',
      workflow: 'aidlc-lite',
      developmentCiAssigned: true,
      content:
        "Follow requirements and architecture planning, task breakdown, human approval before coding, independent read-only AI review, reviewed implementation approval, and human release approval before final staging. This group shares Group B's CI integration contract. Submit candidate checkpoints through the run-scoped CI request file and read only the matching report from the provided feedback file. Never seek CI credentials or another run’s output.",
    }),
  });

/** Resolve only the assigned group's versioned protocol instruction. */
export function instructionsForGroup(input: unknown): GroupInstructions {
  const parsed = ExperimentGroupSchema.safeParse(input);
  if (!parsed.success) throw new Error('Unknown experiment group');
  return GROUP_INSTRUCTIONS[parsed.data];
}
