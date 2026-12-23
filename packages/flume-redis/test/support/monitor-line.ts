export function monitorLine(address: string, ...args: string[]): string {
	return `1796648251.579503 [0 ${address}] ${args.map((arg) => `"${arg}"`).join(" ")}`;
}
