export function infoServer(fields: Record<string, string>): string {
	const lines = Object.entries(fields).map(([key, value]) => `${key}:${value}`);
	return ["# Server", ...lines, ""].join("\r\n");
}
