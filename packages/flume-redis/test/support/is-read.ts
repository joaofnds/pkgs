import { MonitoredCommand } from "../monitored-commands";

export function isRead({ args }: MonitoredCommand): boolean {
	return /^(client id|xautoclaim|xreadgroup)/i.test(args.join(" "));
}
