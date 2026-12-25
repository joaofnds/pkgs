import { SentCommand } from "./sent-commands";

const CONNECTION_KINDS = [
	"reading",
	"publishing",
	"deduplication",
	"control",
	"transaction",
] as const;

export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

type CommandKinds = Readonly<Record<string, readonly string[]>>;

export interface MisplacedCommand {
	readonly kind: ConnectionKind | "unknown";
	readonly signature: string;
}

/** Without the watched forms, a check or a close that lands between a section's `WATCH` and its end would fail the run. */
const UPKEEP: CommandKinds = {
	"the driver's handshake, the checks that the server answers and takes writes, the check of each dial that it has loaded its dataset, and the ping of a close":
		[
			"AUTH",
			"HELLO",
			"CLIENT SETNAME",
			"CLIENT SETINFO",
			"INFO PERSISTENCE",
			"INFO REPLICATION",
			"watched INFO REPLICATION",
			"PING",
			"watched PING",
		],
};

const CONFIRMATION = ["WAIT", "WAITAOF"];

const COMMAND_KINDS: Readonly<Record<ConnectionKind, CommandKinds>> = {
	reading: {
		"claims and reads": [
			"XPENDING stream IDLE",
			"XPENDING redrive IDLE",
			"XCLAIM stream",
			"XCLAIM redrive",
			"XPENDING stream range",
			"XPENDING redrive range",
			"XREADGROUP stream",
			"XREADGROUP redrive",
		],
		"the CLIENT ID its unblock at stop names": ["CLIENT ID"],
	},
	publishing: {
		"emits with their WAIT or WAITAOF": ["XADD stream *", ...CONFIRMATION],
	},
	deduplication: {
		"deduplicated emits with their WAIT or WAITAOF": [
			"WATCH emit",
			"watched TYPE stream",
			"watched GET topic",
			"watched GET emit",
			"watched SET emit",
			"watched UNWATCH",
			"watched MULTI",
			"queued XADD stream *",
			"queued SET emit",
			"queued EXEC",
			"UNWATCH",
			"DEL emit",
			...CONFIRMATION,
		],
	},
	control: {
		acknowledgements: ["XACK stream", "XACK redrive"],
		"extensions and hand-backs": [
			"XCLAIM stream JUSTID",
			"XCLAIM redrive JUSTID",
		],
		"fence checks": ["XPENDING stream range", "XPENDING redrive range"],
		"record reads and the first write of an entry": [
			"GET topic",
			"GET sub",
			"SET topic NX",
			"SET sub NX",
		],
		"server-time samples": ["TIME"],
		"memory reads": ["INFO MEMORY"],
		"the acknowledged trims": [
			"SET acktrim NX",
			"XINFO GROUPS stream",
			"XINFO GROUPS redrive",
			"XINFO STREAM stream",
			"XINFO STREAM redrive",
			"XPENDING stream summary",
			"XPENDING redrive summary",
			"XTRIM stream",
			"XTRIM redrive",
		],
		"the broadcast observations": [
			"XINFO GROUPS stream",
			"XINFO CONSUMERS stream",
		],
		"the deletion of dead positions": [
			"XGROUP DESTROY stream",
			"EXISTS stream",
		],
		"the server checks at start, the start check's WAIT or WAITAOF and its empty transaction among them":
			[
				"MULTI",
				"queued EXEC",
				"INFO SERVER",
				"INFO PERSISTENCE",
				"INFO REPLICATION",
				"CONFIG GET",
				...CONFIRMATION,
			],
		"the creation and deletion of the resources of topics, subscriptions and positions":
			[
				"TYPE stream",
				"TYPE park",
				"TYPE redrive",
				"EXISTS stream",
				"XINFO GROUPS stream",
				"XINFO GROUPS redrive",
				"XADD stream 0-1",
				"XADD park 0-1",
				"XADD redrive 0-1",
				"XGROUP CREATE stream",
				"XGROUP CREATE redrive",
				"MULTI",
				"queued XGROUP CREATE stream",
				"queued INCR starts",
				"queued EXEC",
				"SISMEMBER subs",
				"SADD subs",
				"SMEMBERS subs",
				"XGROUP DESTROY stream",
				"UNLINK stream",
				"UNLINK park",
			],
		"the sweep's lock claim and its reads outside its transactions": [
			"SET sweep NX",
			"SMEMBERS subs",
			"EXISTS stream",
			"EXISTS redrive",
			"XRANGE intent",
			"TIME",
		],
		"the gap records a lost resource writes": ["HINCRBY gaps"],
		"the length reads behind maxEntries": ["XLEN stream"],
		"the reads that refresh the gap totals and backlogs status() reports": [
			"HGETALL gaps",
			"XLEN park",
			"XINFO GROUPS stream",
		],
		"the parked listing": ["XRANGE park"],
		"the unblock of a reading connection at stop": ["CLIENT UNBLOCK"],
	},
	transaction: {
		"record replacements": [
			"WATCH topic",
			"WATCH sub",
			"watched GET topic",
			"watched GET sub",
			"watched MULTI",
			"queued SET topic",
			"queued SET sub",
			"queued EXEC",
		],
		"the sweep's chunks and counts": [
			"WATCH intent",
			"XRANGE park",
			"watched XRANGE intent",
			"watched EXISTS stream",
			"watched XINFO STREAM stream",
			"watched XINFO GROUPS stream",
			"watched MULTI",
			"MULTI",
			"queued XADD intent *",
			"queued XDEL intent",
			"queued XTRIM stream",
			"queued XTRIM park",
			"queued XINFO STREAM stream",
			"queued XINFO GROUPS stream",
			"queued XPENDING stream range",
			"queued HINCRBY gaps",
			"queued HSET gaps",
			"queued SET unparkmark",
			"queued EXEC",
			"watched HGET gaps",
		],
		"the release of the sweep's lock after a failed sweep": [
			"WATCH sweep",
			"watched GET sweep",
			"watched MULTI",
			"queued DEL sweep",
			"queued EXEC",
		],
		"parking and redrive": [
			"WATCH parkmark",
			"WATCH unparkmark",
			"watched TYPE park",
			"watched TYPE redrive",
			"watched XPENDING stream range",
			"watched XPENDING redrive range",
			"watched XRANGE park",
			"watched MULTI",
			"queued XADD park *",
			"queued XADD redrive *",
			"queued XACK stream",
			"queued XACK redrive",
			"queued XDEL park",
			"queued SET parkmark",
			"queued SET unparkmark",
			"queued EXEC",
		],
		"the end of each WATCH transaction": ["UNWATCH", "watched UNWATCH"],
	},
};

const FLUME_CONNECTION = /^flume:(?:[^:]+:)?(.*)$/;

const KINDS_BY_PURPOSE: readonly (readonly [RegExp, ConnectionKind])[] = [
	[/^read:./, "reading"],
	[/^publish$/, "publishing"],
	[/^publish:\d+$/, "deduplication"],
	[/^control$/, "control"],
	[/^transaction$/, "transaction"],
];

function connectionKindOf(
	name: string,
): ConnectionKind | "unknown" | "foreign" {
	const purpose = FLUME_CONNECTION.exec(name)?.[1];
	if (purpose === undefined) return "foreign";

	const known = KINDS_BY_PURPOSE.find(([pattern]) => pattern.test(purpose));
	if (known === undefined) return "unknown";

	return known[1];
}

function runs(kind: ConnectionKind | "unknown", signature: string): boolean {
	if (kind === "unknown") return false;

	return Object.values({ ...UPKEEP, ...COMMAND_KINDS[kind] }).some((commands) =>
		commands.includes(signature),
	);
}

export function misplacedCommands(
	sent: readonly SentCommand[],
): MisplacedCommand[] {
	const misplaced = new Map<string, MisplacedCommand>();

	for (const { connection, signature } of sent) {
		const kind = connectionKindOf(connection);
		if (kind === "foreign" || runs(kind, signature)) continue;

		misplaced.set(`${kind} ${signature}`, { kind, signature });
	}

	return Array.from(misplaced.values());
}

export function connectionKindsSeen(
	sent: readonly SentCommand[],
): ConnectionKind[] {
	const seen = new Set(
		sent.map(({ connection }) => connectionKindOf(connection)),
	);
	return CONNECTION_KINDS.filter((kind) => seen.has(kind));
}
