import {
	drift,
	fields,
	RedisRegistration,
	RedisTopologyClient,
} from "./redis-registration";

const runtimeCommands = new Set([
	"-@all",
	"+get",
	"+time",
	"+watch",
	"+unwatch",
	"+multi",
	"+exec",

	"+acl|whoami",
	"+type",
	"+xinfo|groups",
	"+xinfo|stream",
	"+xreadgroup",
	"+xautoclaim",
	"+xclaim",
	"+xpending",
	"+xack",
	"+xlen",
	"+xrange",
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
	parkingSinks?: readonly string[],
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
			...part.subscriptions.flatMap((member) => [
				addresses.stream(member.parking),
				addresses.replay(member.parking),
			]),
		]),
	);
	const states = new Map(
		manifest.topics.flatMap((part) =>
			part.subscriptions.map(
				(member) =>
					[
						addresses.parkingState(member.parking),
						addresses.stream(member.parking),
					] as const,
			),
		),
	);
	const writes = new Set<string>();
	const preserved: string[] = [];
	const decisionSinks = new Set<string>();
	let registeredClaim = false;
	for (const raw of selectors) {
		const selector = fields(raw);
		const commands = String(selector.get("commands"))
			.split(" ")
			.sort()
			.join(" ");
		const keys = String(selector.get("keys")).split(" ");
		if (commands === "+hdel +hget +hmget +hset +hsetnx -@all" && keys.length) {
			for (const key of keys) {
				const sink = states.get(key.slice(1));
				if (!key.startsWith("~") || !sink)
					throw drift("unscoped parking decision selector");
				decisionSinks.add(sink);
			}
			preserved.push(`(+hdel +hget +hmget +hset +hsetnx ${keys.join(" ")})`);
			continue;
		}
		if (commands === "+del +get +set -@all") {
			for (const key of keys) {
				const sink =
					key.startsWith("~") &&
					(key.endsWith(":attempt")
						? states.get(key.slice(1, -8))
						: key.endsWith(":slot:*")
							? states.get(key.slice(1, -7))
							: undefined);
				if (!sink) throw drift("unscoped parking attempt fence");
				decisionSinks.add(sink);
			}
			preserved.push(`(+get +set +del ${keys.join(" ")})`);
			continue;
		}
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
		if (
			commands !== "+xadd -@all" ||
			!keys.every((key) => key.startsWith("~") && streams.has(key.slice(1)))
		)
			throw drift("unscoped runtime selector");
		for (const key of keys) writes.add(key.slice(1));
	}
	if (expectedClaim !== null && !registeredClaim)
		throw drift("missing broadcast claim selector");
	if (
		[...decisionSinks].some(
			(key) =>
				!writes.has(key) || (parkingSinks && !parkingSinks.includes(key)),
		)
	)
		throw drift("parking decision selector outside enrolled writer routes");
	return { writes, preserved };
}
