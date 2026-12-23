export function asUser(name: string, server: string): string {
	const url = new URL(server);

	url.username = name;
	url.password = name;

	return url.toString();
}
