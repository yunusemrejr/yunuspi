import { sleep as aiSleep } from "@yunuspi/ai/utils/sleep";
/**
 * Sleep helper that respects abort signal.
 */
export function sleep(ms, signal) {
    return aiSleep(ms, signal, () => new Error("Aborted"));
}
