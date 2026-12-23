import { Flume } from "@joaofnds/flume";

export interface Backlog {
	readonly lag?: number;
	readonly parked: number;
}

export function backlogOf(app: Flume, subscription: string): Backlog {
	const entry = app
		.status()
		.backlog.find((backlog) => backlog.subscription === subscription);

	return { lag: entry?.lag, parked: entry?.parked ?? 0 };
}
