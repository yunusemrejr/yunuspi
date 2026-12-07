import pLimit from "p-limit";

/** Queries of one call that may be in flight together; provider pacing still spaces their starts. */
export const SEARCH_CONCURRENCY = 3;

export async function searchEach(queries: string[], run: (query: string, index: number) => Promise<void>): Promise<void> {
	const limit = pLimit(SEARCH_CONCURRENCY);
	await Promise.all(queries.map((query, index) => limit(() => run(query, index))));
}
