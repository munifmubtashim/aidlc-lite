import { Command, CommanderError } from 'commander';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { userInfo } from 'node:os';
import { Ledger } from './ledger.js';
import { researcherUid } from './native-fs.js';
import { parseGate, trimPythonWhitespace } from './schemas.js';
import { Workflow } from './workflow.js';

export interface CliIO {
  readonly isInteractive: boolean;
  readonly prompt: (question: string) => Promise<string>;
  readonly writeOut: (text: string) => void;
  readonly writeError: (text: string) => void;
  readonly approver: () => string;
}

const defaultIO: CliIO = {
  isInteractive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  prompt: (question) => promptOn(process.stdin, process.stdout, question),
  writeOut: (text) => process.stdout.write(text),
  writeError: (text) => process.stderr.write(text),
  approver: () => {
    if (researcherUid() === undefined) {
      throw new Error(
        'Human approval requires a supported researcher OS identity',
      );
    }
    return userInfo().username;
  },
};

/** Reject EOF so an unanswered human decision cannot leave the CLI hanging. */
export async function promptOn(
  input: Readable,
  output: Writable,
  question: string,
): Promise<string> {
  const terminal = createInterface({ input, output });
  try {
    return await new Promise<string>((resolve, reject) => {
      terminal.once('close', () =>
        reject(new Error('Input closed before a response was provided')),
      );
      terminal.question(question).then(resolve, reject);
    });
  } finally {
    terminal.close();
  }
}

class CliUsageError extends Error {}

function parseCliGate(value: unknown): ReturnType<typeof parseGate> {
  try {
    return parseGate(value);
  } catch (error) {
    throw new CliUsageError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function withLedger<T>(
  path: string,
  action: (ledger: Ledger) => Promise<T>,
): Promise<T> {
  const ledger = await Ledger.open(path);
  try {
    return await action(ledger);
  } finally {
    ledger.close();
  }
}

function configureProgram(io: CliIO): Command {
  const program = new Command();
  program
    .name('aidlc')
    .description('Researcher-operated AI-DLC Lite workflow controls')
    .requiredOption('--ledger <path>', 'Private researcher directory')
    .configureOutput({
      writeOut: io.writeOut,
      writeErr: io.writeError,
      outputError: (str, write) => write(str),
    })
    .exitOverride();

  const create = program.command('create').requiredOption('--task <task>');
  create.action(async () => {
    await withLedger(
      program.opts<{ ledger: string }>().ledger,
      async (ledger) => {
        io.writeOut(
          `${await new Workflow(ledger).create(create.opts<{ task: string }>().task)}\n`,
        );
      },
    );
  });

  const quarantine = program
    .command('quarantine')
    .requiredOption('--digest <digest>');
  quarantine.action(async () => {
    await withLedger(
      program.opts<{ ledger: string }>().ledger,
      async (ledger) => {
        const destination = await new Workflow(ledger).quarantine(
          quarantine.opts<{ digest: string }>().digest,
        );
        io.writeOut(`${destination}\n`);
      },
    );
  });

  for (const name of [
    'start',
    'status',
    'submit',
    'decide',
    'permit',
    'finish',
    'fail',
    'exhaust',
  ]) {
    const command = program.command(name).requiredOption('--run <run>');
    if (['submit', 'decide', 'permit'].includes(name)) {
      command.requiredOption('--gate <gate>', 'Workflow gate');
    }
    if (['fail', 'exhaust'].includes(name)) {
      command.requiredOption('--reason <reason>', 'Reason for stopping');
    }
    command.action(async () => {
      const options = command.opts<{
        run: string;
        gate?: string;
        reason?: string;
      }>();
      // Validate command arguments before opening the ledger, which may create it.
      const gate = ['submit', 'permit', 'decide'].includes(name)
        ? parseCliGate(options.gate)
        : undefined;
      await withLedger(
        program.opts<{ ledger: string }>().ledger,
        async (ledger) => {
          const workflow = new Workflow(ledger);
          if (name === 'submit') {
            io.writeOut(`${await workflow.submit(options.run, gate!)}\n`);
          } else if (name === 'permit') {
            io.writeOut(`${await workflow.permit(options.run, gate!)}\n`);
          } else if (name === 'decide') {
            await decide(workflow, options.run, gate!, io);
          } else if (name === 'status') {
            io.writeOut(
              `${JSON.stringify(await workflow.status(options.run))}\n`,
            );
          } else if (name === 'start') {
            await workflow.start(options.run);
          } else if (name === 'finish') {
            await workflow.finish(options.run);
          } else if (name === 'fail') {
            await workflow.fail(options.run, options.reason ?? '');
          } else {
            await workflow.exhaust(options.run, options.reason ?? '');
          }
        },
      );
    });
  }
  return program;
}

async function decide(
  workflow: Workflow,
  runId: string,
  gate: ReturnType<typeof parseGate>,
  io: CliIO,
) {
  if (!io.isInteractive) {
    throw new Error('A researcher must decide in an interactive terminal');
  }
  const { taskId, submission, path } = await workflow.pendingDecision(
    runId,
    gate,
  );
  io.writeOut(
    `Run ${runId}, task ${taskId}, ${gate} evidence ${submission.digest}\n`,
  );
  io.writeOut(`Inspect evidence in ${path}\n`);
  const decision = trimPythonWhitespace(
    await io.prompt('Type approve, rework, or reject: '),
  );
  if (!['approve', 'rework', 'reject'].includes(decision)) {
    throw new Error('Unknown decision');
  }
  const comments = trimPythonWhitespace(
    await io.prompt('Comments or reason: '),
  );
  if (!comments) {
    throw new Error('Enter comments or a reason');
  }
  const approver = io.approver();
  await workflow.decide(
    runId,
    gate,
    submission.digest,
    submission.sequence,
    decision as 'approve' | 'rework' | 'reject',
    comments,
    approver,
  );
}

export async function main(
  argv = process.argv.slice(2),
  io: CliIO = defaultIO,
): Promise<number> {
  const program = configureProgram(io);
  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? 0 : 2;
    }
    io.writeError(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    if (error instanceof CliUsageError) {
      return 2;
    }
    return 1;
  }
}
