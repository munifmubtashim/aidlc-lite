import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createGitHubAppJwt,
  assertAcceptanceOptIn,
  decodeKeychainPrivateKey,
  mintInstallationToken,
  trustedGitleaksPath,
} from '../../scripts/run-live-ci-acceptance.mjs';

const permissions = {
  contents: 'write',
  actions: 'write',
  checks: 'read',
  metadata: 'read',
};

function makeTokenResponse(overrides = {}, now = 1_700_000_000_000) {
  return {
    token: 'synthetic-installation-token-value',
    expires_at: new Date(now + 30 * 60_000).toISOString(),
    permissions,
    repositories: [{ full_name: 'researcher/task-repository' }],
    ...overrides,
  };
}

describe('local GitHub App token setup', () => {
  it('accepts raw or Keychain CLI hex output and validates the RSA key', () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = keys.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(decodeKeychainPrivateKey(pem)).toBe(pem.trim());
    expect(decodeKeychainPrivateKey(Buffer.from(pem).toString('hex'))).toBe(
      pem.trim(),
    );
    expect(() => decodeKeychainPrivateKey('not a private key')).toThrow(
      'not a valid RSA private key',
    );
  });

  it('requires explicit acceptance opt-in and rejects production enablement', () => {
    expect(() => assertAcceptanceOptIn({})).toThrow(
      'Set AIDLC_GITHUB_ACCEPTANCE_MODE=true',
    );
    expect(() =>
      assertAcceptanceOptIn({
        AIDLC_GITHUB_ACCEPTANCE_MODE: 'true',
        AIDLC_GITHUB_LIVE_ACCEPTED: 'true',
      }),
    ).toThrow('Unset AIDLC_GITHUB_LIVE_ACCEPTED');
    expect(() =>
      assertAcceptanceOptIn({ AIDLC_GITHUB_ACCEPTANCE_MODE: 'true' }),
    ).not.toThrow();
  });

  it('rejects a scanner placed under a same-owner group-writable directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gitleaks-path-'));
    const binaryDirectory = join(root, 'bin');
    await mkdir(binaryDirectory);
    await writeFile(join(binaryDirectory, 'gitleaks'), '#!/bin/sh\nexit 0\n');
    await chmod(join(binaryDirectory, 'gitleaks'), 0o555);
    await chmod(binaryDirectory, 0o775);
    try {
      expect(() => trustedGitleaksPath(binaryDirectory)).toThrow(
        'No trusted, non-shared-writable Gitleaks executable found',
      );
    } finally {
      await chmod(binaryDirectory, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('creates a short-lived RS256 App JWT with the App ID as issuer', () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwt = createGitHubAppJwt(
      '123456',
      keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      1_700_000_000,
    );
    const [header, payload, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
      iat: 1_699_999_940,
      exp: 1_700_000_540,
      iss: '123456',
    });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    verifier.end();
    expect(
      verifier.verify(keys.publicKey, Buffer.from(signature, 'base64url')),
    ).toBe(true);
  });

  it('requests only one repository and the broker-required permissions', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    let request;
    const now = 1_700_000_000_000;
    const result = await mintInstallationToken(
      {
        appId: '123456',
        installationId: '987654',
        owner: 'researcher',
        repository: 'task-repository',
        privateKey: keys.privateKey
          .export({ type: 'pkcs8', format: 'pem' })
          .toString(),
      },
      async (url, options) => {
        request = { url, options };
        return Response.json(makeTokenResponse({}, now));
      },
      now,
    );
    expect(request.url).toBe(
      'https://api.github.com/app/installations/987654/access_tokens',
    );
    expect(request.options.method).toBe('POST');
    expect(request.options.headers.Authorization).toMatch(/^Bearer /u);
    expect(JSON.parse(request.options.body)).toEqual({
      repositories: ['task-repository'],
      permissions,
    });
    expect(result).toEqual({
      token: 'synthetic-installation-token-value',
      expiresAt: makeTokenResponse({}, now).expires_at,
    });
  });

  it('rejects wrong repository, insufficient permission, and failed exchange', async () => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const config = {
      appId: '123456',
      installationId: '987654',
      owner: 'researcher',
      repository: 'task-repository',
      privateKey: keys.privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString(),
    };
    const now = 1_700_000_000_000;
    await expect(
      mintInstallationToken(
        config,
        async () =>
          Response.json(
            makeTokenResponse({
              repositories: [{ full_name: 'researcher/other-repository' }],
            }),
          ),
        now,
      ),
    ).rejects.toThrow('unexpected token scope or expiry');
    await expect(
      mintInstallationToken(
        config,
        async () =>
          Response.json(
            makeTokenResponse({
              permissions: { ...permissions, contents: 'read' },
            }),
          ),
        now,
      ),
    ).rejects.toThrow('unexpected token scope or expiry');
    await expect(
      mintInstallationToken(
        config,
        async () => new Response('', { status: 401 }),
        now,
      ),
    ).rejects.toThrow('HTTP 401');
  });
});
