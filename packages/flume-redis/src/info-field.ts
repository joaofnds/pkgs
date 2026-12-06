/** Reads one `name:value` line from an `INFO` reply. */
export function infoField(info: string, name: string): string | undefined {
	const prefix = `${name}:`;
	const line = info.split(/\r?\n/).find((entry) => entry.startsWith(prefix));
	return line?.slice(prefix.length);
}
