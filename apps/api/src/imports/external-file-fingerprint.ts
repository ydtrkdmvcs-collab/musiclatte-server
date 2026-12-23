import type { BigIntStats } from 'node:fs';

/** Identity of one observed file; integers are decimal strings because SQLite keeps 64 bits. */
export interface ExternalFileFingerprint {
  device: string;
  inode: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  linkCount: number;
}

export function externalFileFingerprint(stat: BigIntStats): ExternalFileFingerprint {
  return {
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    linkCount: Number(stat.nlink),
  };
}

export function sameExternalFile(
  left: ExternalFileFingerprint,
  right: ExternalFileFingerprint | null,
): boolean {
  return (
    right !== null &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.linkCount === right.linkCount
  );
}
