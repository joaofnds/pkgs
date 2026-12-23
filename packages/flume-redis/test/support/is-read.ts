import { MonitoredCommand } from "../monitored-commands";

export function isRead({ args }: MonitoredCommand): boolean {
	return /^(client id|xclaim|xpending|xreadgroup)\b/i.test(args.join(" "));
}
