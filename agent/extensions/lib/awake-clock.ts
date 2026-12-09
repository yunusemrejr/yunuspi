/**
 * Time the machine spent suspended. Timers and `Date.now()` keep running across a laptop sleep
 * for the wall clock but the monotonic clock stops, so wall delta minus monotonic delta between
 * two looks is the sleep. A watcher that measures "no output for N minutes" credits that time
 * back, or it reports a healthy child or task as silent the moment the lid opens.
 */

/** Gaps shorter than this are clock jitter, not a sleep. */
export const SUSPEND_MIN_MS = 5_000;
const KEPT_INTERVALS = 64;

export interface ClockSources {
	/** Wall clock, ms. */
	wall(): number;
	/** Monotonic clock that stops while the machine is suspended, ms. */
	mono(): number;
}

export interface AwakeClock {
	/** The suspend gap since the previous call, in ms; 0 when there was none. Also records it for `credit`. */
	suspendGap(): number;
	/** `since` moved forward by the time the machine slept after it, never past `now`. */
	credit(since: number, now?: number): number;
}

const system: ClockSources = { wall: Date.now, mono: () => performance.now() };

export function createAwakeClock(sources: ClockSources = system): AwakeClock {
	let lastWall = sources.wall();
	let lastMono = sources.mono();
	/** Each sleep as [start, end] on the wall clock; the end is when it was noticed. */
	const slept: Array<[number, number]> = [];
	const suspendGap = (): number => {
		const wall = sources.wall();
		const mono = sources.mono();
		const gap = wall - lastWall - (mono - lastMono);
		lastWall = wall;
		lastMono = mono;
		if (gap <= SUSPEND_MIN_MS) return 0;
		slept.push([wall - gap, wall]);
		if (slept.length > KEPT_INTERVALS) slept.shift();
		return gap;
	};
	return {
		suspendGap,
		credit(since, now = sources.wall()) {
			suspendGap();
			let credit = 0;
			for (const [from, to] of slept) credit += Math.max(0, Math.min(to, now) - Math.max(from, since));
			return Math.min(now, since + credit);
		},
	};
}

/** The process-wide clock the watchers share. */
export const awakeClock: AwakeClock = createAwakeClock();
