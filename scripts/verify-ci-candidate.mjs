import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const [root] = process.argv.slice(2);
const expectedSha = process.env.CANDIDATE_SHA;
const expectedDigest = process.env.CANDIDATE_DIGEST;
if (
  !root ||
  !/^[a-f0-9]{40}$/u.test(expectedSha ?? '') ||
  !/^[a-f0-9]{64}$/u.test(expectedDigest ?? '')
) {
  throw new Error('Missing or invalid candidate identity inputs');
}

const git = (args, encoding = 'utf8') =>
  execFileSync('git', ['-C', root, ...args], {
    ...(encoding === 'buffer' ? {} : { encoding }),
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const actualSha = git(['rev-parse', 'HEAD']).trim();
if (actualSha !== expectedSha) {
  throw new Error('Checked out commit does not match the requested candidate');
}
const entries = git(['ls-tree', '-rz', '--full-tree', 'HEAD'], 'buffer');
const files = [];
for (const item of entries.toString('utf8').split('\0').filter(Boolean)) {
  const tab = item.indexOf('\t');
  if (tab < 0) throw new Error('Invalid Git tree entry');
  const [mode, type, blobSha] = item.slice(0, tab).split(' ');
  const path = item.slice(tab + 1);
  if (type !== 'blob' || !['100644', '100755'].includes(mode)) {
    throw new Error('Candidate tree contains an unsupported entry type');
  }
  if (
    path.startsWith('/') ||
    path.includes('\\') ||
    path
      .split('/')
      .some((part) =>
        ['', '.', '..', '.git', '.adlc', '.experiment-ci'].includes(part),
      ) ||
    path === '.experiment-ci-request.json'
  ) {
    throw new Error('Candidate tree contains a reserved path');
  }
  const content = git(['cat-file', 'blob', blobSha], 'buffer');
  files.push({
    path,
    mode,
    sha256: createHash('sha256').update(content).digest('hex'),
    size: content.length,
  });
}
files.sort((left, right) =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
);
const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex');
if (digest !== expectedDigest) {
  throw new Error(
    'Checked out candidate content digest does not match the request',
  );
}
console.log(`candidate verified: ${actualSha} ${digest}`);
