/** Persist a directory entry after a create or rename. A no-op on Windows, which cannot flush a directory. */
export declare function syncDirectory(path: string): void;
