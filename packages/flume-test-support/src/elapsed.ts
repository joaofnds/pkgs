import { Clock } from "@joaofnds/flume";

export function elapsed(ms: number, clock: Clock): Promise<void> {
	const done = Promise.withResolvers<void>();

	clock.after(ms, done.resolve);

	return done.promise;
}
