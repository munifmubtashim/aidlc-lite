import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assetForArch,
  expectedChecksum,
  verifyChecksum,
} from '../runtime/local-ci/install-gitleaks.mjs';

describe('local CI Gitleaks installer', () => {
  it('selects only supported Linux release assets', () => {
    expect(assetForArch('8.30.1', 'x64')).toBe(
      'gitleaks_8.30.1_linux_amd64.tar.gz',
    );
    expect(assetForArch('8.30.1', 'arm64')).toBe(
      'gitleaks_8.30.1_linux_arm64.tar.gz',
    );
    expect(() => assetForArch('8.30.1', 'arm')).toThrow(/Unsupported/u);
    expect(() => assetForArch('../8.30.1', 'x64')).toThrow(/Invalid/u);
  });

  it('selects one exact checksum entry and accepts GNU filename markers', () => {
    const asset = 'gitleaks_8.30.1_linux_amd64.tar.gz';
    const digest = 'a'.repeat(64);
    expect(expectedChecksum(`${digest} *${asset}\n`, asset)).toBe(digest);
    expect(() => expectedChecksum(`${digest} other.tar.gz\n`, asset)).toThrow(
      /No unique/u,
    );
    expect(() =>
      expectedChecksum(`${digest} ${asset}\n${digest} ${asset}\n`, asset),
    ).toThrow(/No unique/u);
  });

  it('verifies exact archive bytes before extraction', () => {
    const bytes = Buffer.from([0x00, 0xff, 0x7f, 0x01]);
    const digest = createHash('sha256').update(bytes).digest('hex');
    expect(() => verifyChecksum(bytes, digest)).not.toThrow();
    expect(() => verifyChecksum(bytes, '0'.repeat(64))).toThrow(
      /checksum mismatch/u,
    );
  });
});
