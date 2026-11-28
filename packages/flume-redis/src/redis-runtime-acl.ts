import {
	drift,
	fields,
	RedisRegistration,
	RedisTopologyClient,
} from "./redis-registration";

const runtimeCommands = new Set([
	"-@all",
	"+get",
	"+acl|whoami",
	"+type",
	"+xinfo|groups",
	"+xreadgroup",
	"+xautoclaim",
	"+xpending",
	"+xack",
	"+xlen",
	"+xrange",
	"+sismember",
	"+ping",
	"+client|setname",
	"+client|setinfo",
	"+hello",
	"+auth",
	"+quit",
]);

export async function runtimeAccess(
	client: RedisTopologyClient,
	user: string,
	registration: RedisRegistration,
	expectedClaim: string | null,
) {
	const row = fields(await client.sendCommand(["ACL", "GETUSER", user]));
	const flags = row.get("flags"),
		passwords = row.get("passwords");
	if (
		!Array.isArray(flags) ||
		!flags.map(String).includes("on") ||
		flags.map(String).includes("nopass") ||
		!Array.isArray(passwords) ||
		!passwords.length
	)
		throw drift("authenticated runtime status");
	const commands = String(row.get("commands")).split(/\s+/);
	if (
		!commands.includes("-@all") ||
		commands.some((command) => !runtimeCommands.has(command))
	)
		throw drift("runtime base ACL");
	const baseKeys = String(row.get("keys") ?? "")
		.split(/\s+/)
		.filter(Boolean);
	const prefix = registration.addresses.aclPattern.slice(1, -1);
	if (
		!baseKeys.every((key) =>
			key.replace(/^(%(?:R|W|RW))?~/, "").startsWith(prefix),
		)
	)
		throw drift("generation-scoped runtime ACL");
	const selectors = row.get("selectors");
	if (!Array.isArray(selectors)) throw drift("runtime write selectors");
	const { addresses, manifest } = registration;
	const streams = new Set(
		manifest.topics.flatMap((part) => [
			addresses.stream(part.topic),
			...part.subscriptions.map((member) => addresses.stream(member.parking)),
		]),
	);
	const receipts = new Set(
		manifest.topics.flatMap((part) =>
			part.subscriptions.map((member) => addresses.redriveKey(member.parking)),
		),
	);
	const writes = new Set<string>();
	const preserved: string[] = [];
	let registeredClaim = false;
	for (const raw of selectors) {
		const selector = fields(raw);
		const commands = String(selector.get("commands"))
			.split(" ")
			.sort()
			.join(" ");
		const keys = String(selector.get("keys")).split(" ");
		if (commands === "+setnx -@all") {
			if (
				!expectedClaim ||
				registeredClaim ||
				keys.length !== 1 ||
				keys[0] !== `~${expectedClaim}`
			)
				throw drift("incarnation requires one exact SETNX selector");
			registeredClaim = true;
			preserved.push(`(+setnx ${keys[0]})`);
			continue;
		}
		const allowed =
			commands === "+xadd -@all"
				? streams
				: commands === "+sadd +sismember -@all"
					? receipts
					: undefined;
		if (
			!allowed ||
			!keys.every((key) => key.startsWith("~") && allowed.has(key.slice(1)))
		)
			throw drift("unscoped runtime selector");
		if (allowed === streams) for (const key of keys) writes.add(key.slice(1));
		else preserved.push(`(+sadd +sismember ${keys.join(" ")})`);
	}
	if (expectedClaim !== null && !registeredClaim)
		throw drift("missing broadcast claim selector");
	return { writes, preserved };
}
