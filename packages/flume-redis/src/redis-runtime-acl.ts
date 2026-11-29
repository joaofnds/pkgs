import { parkingHashCommands, parkingStringCommands } from "./redis-addresses";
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
	const hashSinks = new Map<string, string>();
	const stringSinks = new Map<string, string>();
	for (const part of manifest.topics) {
		for (const member of part.subscriptions) {
			const sink = addresses.stream(member.parking);
			const keys = addresses.parkingKeys(member);
			for (const key of keys.hashes) hashSinks.set(`~${key}`, sink);
			for (const key of keys.strings) stringSinks.set(`~${key}`, sink);
		}
	}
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
		if (
			commands === `${parkingHashCommands} -@all` ||
			commands === `${parkingStringCommands} -@all`
		) {
			const hashes = commands === `${parkingHashCommands} -@all`;
			const allowed = hashes ? hashSinks : stringSinks;
			for (const key of keys) {
				const sink = allowed.get(key);
				if (!sink) throw drift("unscoped parking decision selector");
				decisionSinks.add(sink);
			}
			preserved.push(
				`(${hashes ? parkingHashCommands : parkingStringCommands} ${keys.join(" ")})`,
			);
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
