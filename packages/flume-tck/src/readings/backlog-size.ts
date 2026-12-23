import { Backlog } from "./backlog-of";

export function backlogSize({ lag = 0, parked }: Backlog): number {
	return lag + parked;
}
