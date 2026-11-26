# Experimental protocol

## Research questions

The thesis measures whether a small, structured AI-assisted workflow changes functional task success when both workflows have CI/CD. The primary comparison is C versus B. A versus B estimates the contribution of CI/CD within conversational development. A versus C compares the combined workflow differences. The study compares packages of practices and cannot isolate the effect of each AI-DLC component. Vibe coding belongs in the literature review.

| Group                   | Development treatment                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A — PDD                 | Ordinary iterative AI-assisted development with informal planning, inspection, local testing, and corrections. Development CI/CD feedback is unavailable.                                                                      |
| B — PDD + CI/CD         | The same conversational workflow and local tools, with the shared automated pipeline and its actual failure reports available for corrections.                                                                                 |
| C — AI-DLC Lite + CI/CD | Requirements and architecture planning, task breakdown, human approval before coding, independent read-only AI review, reviewed implementation approval, the shared CI/CD pipeline, and human release approval before staging. |

## Framework technology stack

The framework runtime is Node.js 24 with strict TypeScript, Commander.js, and Zod. Vitest, ESLint, Prettier, Semgrep, and `npm audit` support framework development checks. Python is used for statistical analysis with pandas, SciPy, statsmodels, and Matplotlib. Fastify is the preferred proposed benchmark backend; PostgreSQL and Prisma are conditional on task needs. These technology choices do not alter experimental treatments, measurements, or analysis.

## Run procedure and controls

1. Version the task brief, predefined stakeholder answers, starter commit, protocol, toolchain, CI workflow, evaluation suite, model identifier and settings, and common limits before a measured batch. Use the same requirements, tools, environment, AI model/version, elapsed time allowance, and total AI budget for each matched set. Charge planning, review, re-review, and correction calls to the same total.
2. Generate and preserve a seeded schedule that randomizes groups within matched task/repetition blocks. Balance group order and developer assignment where feasible. Preserve the realized order and log deviations. Generate a new workspace and start a fresh session for every run. Exclude previous solutions, session memory, other workspaces, and the researcher repository.
3. Start elapsed timing when the brief is released. Proposed rule for approval is to charge all development wall time, including gate, CI, and staging waits, to the common cap. Record active human time and pipeline wait separately. Stop at submission, time or usage limit, rejection, or unrecoverable failure. If a hard token limit is unsupported, check recorded usage between calls and record overshoot, partial usage, and enforcement method.
4. Give each group the same predefined clarification answers on request. Use a researcher script for stakeholder responses and approval comments. Log out-of-script coaching and unsolicited changes as deviations. A/B participants can plan informally, inspect and test code, and correct errors as usual.
5. Freeze the submission before evaluation. An independent evaluator receives a pseudonymous artifact ID and the task, with group withheld where feasible. Run hidden acceptance and regression tests, build, isolated deployment, smoke checks, security analysis, and static metrics using pinned tools. Keep the suite and all evaluator feedback out of development sessions. Adjudicate security findings using a predefined rubric and evidence.

## Outcomes and analysis

Functional task success requires every required hidden acceptance and regression test to pass. Freeze and evaluate any safely captured candidate from an incomplete, failed, or timed-out run using the same suite. A run with no evaluable submission counts as unsuccessful for the primary all-attempts outcome. An evaluator infrastructure failure triggers a retry of the same snapshot. If it remains unresolved, record missing evaluation and report sensitivity to that missingness. Keep every attempted run in the dataset and preserve the original termination category.

Export one row per run with UTC timing, group and task metadata, model/version, artifact identity, development effort, usage/cost, review and CI events, outcome fields, termination reason, and deviations. Preserve provenance for automatic measurements, manual entries, and documented estimates. Missing measurements remain missing. Group A development CI fields are not applicable. Development staging and independent evaluation deployment are distinct events. Use identical final outcome definitions across groups.

Pre-specify a C-versus-B contrast at 0.05 in a logistic mixed-effects model with group as a fixed effect and task as a random intercept. Matched repetitions stay within task clusters. Pilot the estimator and publish fit criteria, including separation and convergence checks. If the fit is unreliable, report the failure and apply a paired task-level permutation test to the difference in mean success across repetitions, with inference assumptions stated. Report paired absolute success differences, model odds ratios when estimable, and task-cluster bootstrap 95% intervals. Resample complete task blocks with all their groups and repetitions together.

For secondary numerical outcomes, predefine task-by-group means across repetitions and use complete matched task sets for Friedman tests and planned paired Wilcoxon signed-rank comparisons. Report coverage, missingness, ties, and effect sizes. Use Holm correction across the prespecified secondary comparisons. Report descriptive summaries, success rates, cost per successful run with cost coverage, failure categories, and exploratory difficulty summaries. Plot success, pass rate, development time, cost, verified security defects, and difficulty contrasts. With too few tasks, report descriptive results and omit unsupported inference.

## Validity and pilot

- Human and model carryover can survive fresh sessions. Randomize order, conceal prior artifacts, and log who ran which task and when.
- Human feedback intensity and hosted CI queue time can differ across groups. Standardize researcher actions, record their duration, and report wait times by group. Extra workflow effort in C is part of the treatment under the proposed shared cap.
- Model aliases, tool updates, changed check suites, and cost estimates weaken reproducibility. Lock available versions, capture raw evidence, record unverifiable versions, and log drift.
- Hidden tests cover only their stated behavior. Review task criteria and evaluation mapping before a batch. Report any group clues left in the evaluated code. Keep AI review findings distinct from independently verified defects.
- Benchmark scope limits generalization. First demonstrate Product CRUD across all groups after authorization. Prepare a five-task pilot spanning CRUD, validation, search/filtering, authentication, and role-based access control. Each task has a unique ID, difficulty, brief, starting commit, public tests where applicable, and independent evaluation criteria. PostgreSQL is optional where justified by a task. Use the pilot to check feasibility, budget adherence, isolation, measurement completeness, and test stability.
- The proposed main study has 30 tasks, ten per difficulty, with two repetitions across three groups for 180 runs. Pilot evidence and supervisor approval determine the final sample, tasks, model, budget, and analysis commitments.
