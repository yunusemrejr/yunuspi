/** Replace exports atomically, privately, without truncating the source session. */
export declare function writeSessionExport(outputPath: string, contents: string | Iterable<string>, sourcePath?: string): string;
