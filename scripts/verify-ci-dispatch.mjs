import { createHash } from 'node:crypto';

const required = [
  'REQUEST_ID',
  'RUN_ID',
  'SEQUENCE',
  'ATTEMPT',
  'PIPELINE_VERSION',
  'WORKFLOW_ID',
  'CANDIDATE_REF',
  'CANDIDATE_SHA',
  'CANDIDATE_DIGEST',
  'WORKFLOW_SHA',
];
for (const name of required) {
  if (!process.env[name])
    throw new Error(`Missing trusted dispatch value: ${name}`);
}

const {
  REQUEST_ID,
  RUN_ID,
  SEQUENCE,
  ATTEMPT,
  PIPELINE_VERSION,
  WORKFLOW_ID,
  CANDIDATE_REF,
  CANDIDATE_SHA,
  CANDIDATE_DIGEST,
  WORKFLOW_SHA,
} = process.env;
if (
  !/^[a-f0-9]{64}$/.test(REQUEST_ID) ||
  !/^[a-f0-9]{64}$/.test(RUN_ID) ||
  !/^[1-9][0-9]{0,2}$/.test(SEQUENCE) ||
  !/^[1-9][0-9]{0,2}$/.test(ATTEMPT) ||
  PIPELINE_VERSION !== 'm3-ci-v1' ||
  !/^[a-f0-9]{40}$/.test(CANDIDATE_SHA) ||
  !/^[a-f0-9]{64}$/.test(CANDIDATE_DIGEST) ||
  !/^[1-9][0-9]{0,11}$/.test(WORKFLOW_ID) ||
  !/^[a-f0-9]{40}$/.test(WORKFLOW_SHA)
) {
  throw new Error('Trusted dispatch values have invalid formats');
}
const expectedRef = `aidlc-experiments/${RUN_ID}/${SEQUENCE}-${CANDIDATE_DIGEST.slice(0, 20)}`;
if (CANDIDATE_REF !== expectedRef) {
  throw new Error('Candidate ref does not match the run and digest');
}
const expectedId = createHash('sha256')
  .update(
    JSON.stringify([
      RUN_ID,
      Number(SEQUENCE),
      Number(ATTEMPT),
      PIPELINE_VERSION,
      CANDIDATE_SHA,
      CANDIDATE_DIGEST,
      Number(WORKFLOW_ID),
      WORKFLOW_SHA,
    ]),
  )
  .digest('hex');
if (REQUEST_ID !== expectedId) {
  throw new Error('Request ID does not bind the dispatched candidate identity');
}
