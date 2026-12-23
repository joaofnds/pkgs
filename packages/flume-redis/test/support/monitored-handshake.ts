import { monitorLine } from "./monitor-line";

export function monitoredHandshake(
	address: string,
	{ name }: { readonly name?: string } = {},
): string[] {
	const named =
		name === undefined ? [] : [monitorLine(address, "CLIENT", "SETNAME", name)];
	return [
		...named,
		monitorLine(address, "CLIENT", "SETINFO", "LIB-VER", "6.3.1"),
		monitorLine(address, "CLIENT", "SETINFO", "LIB-NAME", "node-redis"),
	];
}
