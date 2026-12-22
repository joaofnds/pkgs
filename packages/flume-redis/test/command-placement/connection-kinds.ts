import { SentCommand } from "./sent-commands";

/** The connections doc-79 Connections and reconnection gives each instance, in its order. */
const CONNECTION_KINDS = [
	"reading",
	"publishing",
	"deduplication",
	"control",
	"transaction",
] as const;

export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

/** A kind of command doc-79 names, by the signatures of the commands it sends. */
interface CommandKind {
	readonly name: string;
	readonly commands: readonly string[];
}

export interface MisplacedCommand {
	readonly kind: ConnectionKind;
	readonly signature: string;
}

/** The driver pings on a fixed timer that no command resets, so a ping may land between a section's `WATCH` and its end. */
const UPKEEP: CommandKind = {
	name: "the driver's handshake and pings",
	commands: [
		"AUTH",
		"HELLO",
		"CLIENT SETNAME",
		"CLIENT SETINFO",
		"PING",
		"watched PING",
	],
};

const CONFIRMATION = ["WAIT", "WAITAOF"];

/** doc-79 Connections and reconnection, Redis: the command kinds each connection runs. `MONITOR` shows no admin command, so a run never checks `CONFIG GET` or `CLIENT UNBLOCK`. A signature two connections share, such as `TIME`, `MULTI`, `UNWATCH`, `WAIT` or `WAITAOF`, passes on either, so a run cannot tell which kind sent it. */
const COMMAND_KINDS: Record<ConnectionKind, readonly CommandKind[]> = {
	reading: [
		{
			name: "claims and reads",
			commands: [
				"XPENDING stream IDLE",
				"XPENDING redrive IDLE",
				"XCLAIM stream",
				"XCLAIM redrive",
				"XREADGROUP stream",
				"XREADGROUP redrive",
			],
		},
		{
			name: "the CLIENT ID its unblock at stop names",
			commands: ["CLIENT ID"],
		},
	],
	publishing: [
		{
			name: "emits with their WAIT or WAITAOF",
			commands: ["XADD stream *", ...CONFIRMATION],
		},
	],
	deduplication: [
		{
			name: "deduplicated emits with their WAIT or WAITAOF",
			commands: [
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
	],
	control: [
		{ name: "acknowledgements", commands: ["XACK stream", "XACK redrive"] },
		{
			name: "extensions and hand-backs",
			commands: ["XCLAIM stream JUSTID", "XCLAIM redrive JUSTID"],
		},
		{
			name: "fence checks",
			commands: ["XPENDING stream range", "XPENDING redrive range"],
		},
		{
			name: "record reads",
			commands: ["GET topic", "GET sub", "EXISTS topic", "EXISTS sub"],
		},
		{ name: "server-time samples", commands: ["TIME"] },
		{ name: "memory reads", commands: ["INFO MEMORY"] },
		{
			name: "the acknowledged trims",
			commands: [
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
		},
		{
			name: "the broadcast observations",
			commands: ["XINFO GROUPS stream", "XINFO CONSUMERS stream"],
		},
		{
			name: "the deletion of dead positions",
			commands: ["XGROUP DESTROY stream", "EXISTS stream"],
		},
		{
			name: "the server checks at start, the start check's WAIT or WAITAOF and its empty transaction among them",
			commands: [
				"MULTI",
				"queued EXEC",
				"INFO SERVER",
				"INFO PERSISTENCE",
				"INFO REPLICATION",
				"CONFIG GET",
				...CONFIRMATION,
			],
		},
		{
			name: "the creation and deletion of the resources of topics, subscriptions and positions",
			commands: [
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
		},
		{
			name: "the sweep's lock claim and its reads outside its transactions",
			commands: [
				"SET sweep NX",
				"SMEMBERS subs",
				"EXISTS stream",
				"EXISTS redrive",
				"XRANGE intent",
				"TIME",
			],
		},
		{
			name: "the gap records a lost resource writes",
			commands: ["HINCRBY gaps"],
		},
		{ name: "the length reads behind maxEntries", commands: ["XLEN stream"] },
		{
			name: "the reads that refresh the gap totals and backlogs status() reports",
			commands: ["HGETALL gaps", "XLEN park", "XINFO GROUPS stream"],
		},
		{ name: "the parked listing", commands: ["XRANGE park"] },
		{
			name: "the unblock of a reading connection at stop",
			commands: ["CLIENT UNBLOCK"],
		},
	],
	transaction: [
		{
			name: "record writes",
			commands: [
				"SET topic NX",
				"SET sub NX",
				"WATCH topic",
				"WATCH sub",
				"watched GET topic",
				"watched GET sub",
				"watched MULTI",
				"queued SET topic",
				"queued SET sub",
				"queued EXEC",
			],
		},
		{
			name: "the sweep's chunks and counts",
			commands: [
				"WATCH intent",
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
		},
		{
			name: "the release of the sweep's lock after a failed sweep",
			commands: [
				"WATCH sweep",
				"watched GET sweep",
				"watched MULTI",
				"queued DEL sweep",
				"queued EXEC",
			],
		},
		{
			name: "parking and redrive",
			commands: [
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
		},
		{
			name: "the end of each WATCH transaction",
			commands: ["UNWATCH", "watched UNWATCH"],
		},
	],
};

const FLUME_CONNECTION =
	/^flume:[^:]+:(?:(control|transaction|publish)|(publish:\d+)|(read:.+))$/;

/** The kind of a flume connection, by the name it gave itself, or undefined for a connection flume did not open. */
function connectionKindOf(name: string): ConnectionKind | undefined {
	const match = FLUME_CONNECTION.exec(name);
	if (match === null) return undefined;

	const [, role, deduplication, reading] = match;
	if (reading !== undefined) return "reading";
	if (deduplication !== undefined) return "deduplication";
	if (role === "publish") return "publishing";

	return role === "control" ? "control" : "transaction";
}

function runs(kind: ConnectionKind, signature: string): boolean {
	return [UPKEEP, ...COMMAND_KINDS[kind]].some(({ commands }) =>
		commands.includes(signature),
	);
}

/** Each signature some flume connection sent although doc-79 gives that connection no kind that sends it, once per connection kind. */
export function misplacedCommands(
	sent: readonly SentCommand[],
): MisplacedCommand[] {
	const misplaced = new Map<string, MisplacedCommand>();
	for (const { connection, signature } of sent) {
		const kind = connectionKindOf(connection);
		if (kind === undefined || runs(kind, signature)) continue;

		misplaced.set(`${kind} ${signature}`, { kind, signature });
	}

	return [...misplaced.values()];
}

/** The kinds of flume connection that sent at least one of the commands, in the order doc-79 lists them. */
export function connectionKindsSeen(
	sent: readonly SentCommand[],
): ConnectionKind[] {
	const seen = new Set(
		sent.map(({ connection }) => connectionKindOf(connection)),
	);

	return CONNECTION_KINDS.filter((kind) => seen.has(kind));
}
