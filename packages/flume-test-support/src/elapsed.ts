import { Clock } from "@joaofnds/flume";

/** Resolves once `ms` have passed on the clock, as a fault that lasts a set time waits out its length. */
export function elapsed(ms: number, clock: Clock): Promise<void> {
	const done = Promise.withResolvers<void>();
	clock.after(ms, done.resolve);
	return done.promise;
}
