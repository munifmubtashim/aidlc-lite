const env = process.env;
const required = [
  'GITHUB_TOKEN',
  'GITHUB_REPOSITORY',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_SHA',
  'GITHUB_WORKFLOW_SHA',
  'GITHUB_SERVER_URL',
  'REQUEST_ID',
  'RUN_ID',
  'SEQUENCE',
  'ATTEMPT',
  'PIPELINE_VERSION',
  'CANDIDATE_REF',
  'CANDIDATE_SHA',
  'CANDIDATE_DIGEST',
  'WORKFLOW_PATH',
  'CANDIDATE_CONCLUSION',
];
for (const name of required) {
  if (!env[name]) throw new Error(`Missing attestation input: ${name}`);
}
const workflowId = Number(env.WORKFLOW_ID);
const runId = Number(env.GITHUB_RUN_ID);
const remoteAttempt = Number(env.GITHUB_RUN_ATTEMPT);
const sequence = Number(env.SEQUENCE);
const attempt = Number(env.ATTEMPT);
if (
  !Number.isSafeInteger(workflowId) ||
  workflowId <= 0 ||
  !Number.isSafeInteger(runId) ||
  runId <= 0 ||
  !Number.isSafeInteger(remoteAttempt) ||
  remoteAttempt <= 0 ||
  !Number.isSafeInteger(sequence) ||
  sequence <= 0 ||
  !Number.isSafeInteger(attempt) ||
  attempt <= 0 ||
  !/^[a-f0-9]{64}$/.test(env.REQUEST_ID) ||
  !/^[a-f0-9]{64}$/.test(env.RUN_ID) ||
  !/^[a-f0-9]{40}$/.test(env.CANDIDATE_SHA) ||
  !/^[a-f0-9]{64}$/.test(env.CANDIDATE_DIGEST) ||
  !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
  !/^[a-f0-9]{40}$/.test(env.GITHUB_WORKFLOW_SHA) ||
  env.PIPELINE_VERSION !== 'm3-ci-v1' ||
  !['success', 'failure', 'cancelled', 'skipped'].includes(
    env.CANDIDATE_CONCLUSION,
  )
) {
  throw new Error('Attestation identity is malformed');
}

const attestation = {
  schemaVersion: 1,
  requestId: env.REQUEST_ID,
  runId: env.RUN_ID,
  sequence,
  attempt,
  pipelineVersion: env.PIPELINE_VERSION,
  candidateRef: env.CANDIDATE_REF,
  candidateSha: env.CANDIDATE_SHA,
  candidateDigest: env.CANDIDATE_DIGEST,
  workflowId,
  workflowPath: env.WORKFLOW_PATH,
  workflowRevision: env.GITHUB_WORKFLOW_SHA,
  workflowRunId: runId,
  workflowRunAttempt: remoteAttempt,
  candidateConclusion: env.CANDIDATE_CONCLUSION,
};
const [owner, repository] = env.GITHUB_REPOSITORY.split('/');
if (!owner || !repository) throw new Error('Invalid GitHub repository context');
const response = await fetch(
  `https://api.github.com/repos/${owner}/${repository}/check-runs`,
  {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: `aidlc-m3-attestation-${env.REQUEST_ID}`,
      head_sha: env.GITHUB_SHA,
      status: 'completed',
      conclusion: 'success',
      external_id: `${env.REQUEST_ID}:${runId}:${remoteAttempt}`,
      details_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`,
      output: {
        title: 'Trusted workflow candidate attestation',
        summary: JSON.stringify(attestation),
      },
    }),
  },
);
if (!response.ok) {
  throw new Error(
    `Could not publish trusted CI attestation (${response.status})`,
  );
}
