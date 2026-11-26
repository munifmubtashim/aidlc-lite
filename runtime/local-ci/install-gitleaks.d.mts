export function assetForArch(version: string, arch: string): string;
export function expectedChecksum(checksumFile: string, asset: string): string;
export function verifyChecksum(data: Uint8Array, expected: string): void;
export function installGitleaks(
  version: string,
  options?: { arch?: string; destination?: string },
): Promise<void>;
