import { MonitoredCommand } from "../monitored-commands";

export function isEntryRead({ args: [name = ""] }: MonitoredCommand): boolean {
	return /^(XRANGE|XREVRANGE|XREAD|XREADGROUP)$/i.test(name);
}
