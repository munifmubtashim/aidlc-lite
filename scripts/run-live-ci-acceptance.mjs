import { createPrivateKey, createSign } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  realpathSync,
  statSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYCHAIN_SERVICE = 'aidlc-lite-m3-github-app-private-key';
const REQUIRED_PERMISSIONS = {
  contents: 'write',
  actions: 'write',
  checks: 'read',
  metadata: 'read',
};

export function decodeKeychainPrivateKey(value) {
  let candidate = value.trim();
  if (
    !candidate.startsWith('-----BEGIN ') &&
    /^(?:[\da-f]{2})+$/iu.test(candidate)
  ) {
    candidate = Buffer.from(candidate, 'hex').toString('utf8').trim();
  }
  try {
    if (createPrivateKey(candidate).asymmetricKeyType !== 'rsa') {
      throw new Error('wrong key type');
    }
  } catch {
    throw new Error('GitHub App Keychain item is not a valid RSA private key');
  }
  return candidate;
}

function encodeJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function createGitHubAppJwt(
  appId,
  privateKey,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  if (
    !/^\d{1,20}$/u.test(appId) ||
    !privateKey ||
    !Number.isSafeInteger(nowSeconds)
  ) {
    throw new Error('GitHub App signing configuration is invalid');
  }
  const unsigned = `${encodeJson({ alg: 'RS256', typ: 'JWT' })}.${encodeJson({
    iat: nowSeconds - 60,
    exp: nowSeconds + 540,
    iss: appId,
  })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${signer.sign(privateKey, 'base64url')}`;
}

export function assertAcceptanceOptIn(env) {
  if (env.AIDLC_GITHUB_LIVE_ACCEPTED === 'true') {
    throw new Error('Unset AIDLC_GITHUB_LIVE_ACCEPTED before acceptance');
  }
  if (env.AIDLC_GITHUB_ACCEPTANCE_MODE !== 'true') {
    throw new Error(
      'Set AIDLC_GITHUB_ACCEPTANCE_MODE=true for live acceptance',
    );
  }
}

export function trustedGitleaksPath(pathValue) {
  for (const directory of (pathValue ?? '').split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue;
    try {
      const binary = realpathSync(join(directory, 'gitleaks'));
      const info = statSync(binary);
      if (
        !info.isFile() ||
        ![0, process.getuid?.()].includes(info.uid) ||
        (info.mode & 0o022) !== 0
      ) {
        continue;
      }
      accessSync(binary, fsConstants.X_OK);
      let parent = dirname(binary);
      let safe = true;
      while (parent !== '/') {
        const parentInfo = statSync(parent);
        const stickyRootTemp =
          parentInfo.uid === 0 && (parentInfo.mode & 0o1000) !== 0;
        if (
          !parentInfo.isDirectory() ||
          ((parentInfo.mode & 0o022) !== 0 && !stickyRootTemp)
        ) {
          safe = false;
          break;
        }
        parent = dirname(parent);
      }
      if (safe) return binary;
    } catch {
      // Ignore missing or untrusted PATH entries and continue searching.
    }
  }
  throw new Error('No trusted, non-shared-writable Gitleaks executable found');
}

export async function mintInstallationToken(
  { appId, installationId, owner, repository, privateKey },
  fetcher = fetch,
  now = Date.now(),
) {
  if (
    !/^\d{1,20}$/u.test(installationId) ||
    !/^[A-Za-z0-9_.-]+$/u.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/u.test(repository)
  ) {
    throw new Error('GitHub App installation target is invalid');
  }
  const jwt = createGitHubAppJwt(appId, privateKey, Math.floor(now / 1000));
  const response = await fetcher(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        repositories: [repository],
        permissions: REQUIRED_PERMISSIONS,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `GitHub App token request failed with HTTP ${response.status}`,
    );
  }
  const payload = await response.json();
  const expiresAt = Date.parse(payload.expires_at);
  if (
    typeof payload.token !== 'string' ||
    payload.token.length < 20 ||
    payload.token.length > 500 ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= now + 30_000 ||
    expiresAt > now + 60 * 60_000 + 30_000 ||
    Object.entries(REQUIRED_PERMISSIONS).some(
      ([permission, level]) => payload.permissions?.[permission] !== level,
    ) ||
    !Array.isArray(payload.repositories) ||
    payload.repositories.length !== 1 ||
    payload.repositories[0]?.full_name?.toLowerCase() !==
      `${owner}/${repository}`.toLowerCase()
  ) {
    throw new Error('GitHub returned an unexpected token scope or expiry');
  }
  return { token: payload.token, expiresAt: new Date(expiresAt).toISOString() };
}

function requiredEnv(env, name) {
  const value = env[name];
  if (!value) throw new Error(`Missing local GitHub App setting: ${name}`);
  return value;
}

async function main() {
  const parentEnv = process.env;
  assertAcceptanceOptIn(parentEnv);
  const appId = requiredEnv(parentEnv, 'AIDLC_GITHUB_APP_ID');
  const installationId = requiredEnv(parentEnv, 'AIDLC_GITHUB_INSTALLATION_ID');
  const owner = requiredEnv(parentEnv, 'AIDLC_GITHUB_OWNER');
  const repository = requiredEnv(parentEnv, 'AIDLC_GITHUB_REPOSITORY');
  const workflowId = requiredEnv(parentEnv, 'AIDLC_GITHUB_WORKFLOW_ID');
  const defaultBranch = requiredEnv(parentEnv, 'AIDLC_GITHUB_DEFAULT_BRANCH');
  if (repository.includes('/')) {
    throw new Error('AIDLC_GITHUB_REPOSITORY must be a repository name only');
  }

  let privateKey;
  try {
    const keychainValue = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', appId, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    privateKey = decodeKeychainPrivateKey(keychainValue);
  } catch {
    throw new Error(
      `Could not read the GitHub App private key from macOS Keychain item ${KEYCHAIN_SERVICE}`,
    );
  }
  if (!privateKey) throw new Error('The GitHub App Keychain item is empty');

  const minted = await mintInstallationToken({
    appId,
    installationId,
    owner,
    repository,
    privateKey,
  });
  privateKey = '';

  const childEnv = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']) {
    if (parentEnv[name]) childEnv[name] = parentEnv[name];
  }
  Object.assign(childEnv, {
    AIDLC_GITHUB_OWNER: owner,
    AIDLC_GITHUB_REPOSITORY: repository,
    AIDLC_GITHUB_WORKFLOW_ID: workflowId,
    AIDLC_GITHUB_DEFAULT_BRANCH: defaultBranch,
    AIDLC_GITHUB_INSTALLATION_TOKEN: minted.token,
    AIDLC_GITHUB_TOKEN_EXPIRES_AT: minted.expiresAt,
    AIDLC_GITHUB_ACCEPTANCE_MODE: 'true',
  });
  const result = spawnSync(
    process.execPath,
    ['scripts/live-ci-acceptance.mjs'],
    {
      cwd: process.cwd(),
      env: childEnv,
      stdio: 'inherit',
      timeout: 65 * 60_000,
    },
  );
  if (result.error)
    throw new Error('Live CI acceptance runner did not complete');
  process.exitCode = result.status ?? 1;
  console.log(
    `Acceptance runner finished; token expiry was ${minted.expiresAt}`,
  );
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main().catch((error) => {
    console.error(
      error instanceof Error ? error.message : 'Acceptance setup failed',
    );
    process.exitCode = 1;
  });
}
