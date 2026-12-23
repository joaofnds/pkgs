export function asUser({
	name,
	server,
}: {
	readonly name: string;
	readonly server: string;
}): string {
	const url = new URL(server);

	url.username = name;
	url.password = name;

	return url.toString();
}
