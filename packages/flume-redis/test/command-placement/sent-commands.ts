import { parseMonitorLine } from "../monitored-commands";

export interface SentCommand {
	/** The name the connection's handshake gave it, or "" when it gave none. */
	readonly connection: string;
	/** The command, the kind of flume key it names, the mode that sets it apart from the command's other uses, and whether a `WATCH` or a `MULTI` was open when it ran, as in "queued XADD park *". */
	readonly signature: string;
}

type Phase = "plain" | "watched" | "queued";

interface Connection {
	name: string;
	phase: Phase;
	handshaking: boolean;
}

const HANDSHAKE_OPENERS = new Set(["AUTH", "HELLO", "CLIENT SETNAME"]);
const KEY_KIND = /^flume:\{[^}]*\}:([a-z]+)/;
const WITH_SUBCOMMAND = new Set([
	"CLIENT",
	"CONFIG",
	"INFO",
	"XGROUP",
	"XINFO",
]);

/** Reads the lines `MONITOR` prints, in order, into the commands each connection sent. */
export class SentCommands {
	private readonly connections = new Map<string, Connection>();

	read(line: string): SentCommand {
		const { address, args } = parseMonitorLine(line);
		const command = commandName(args);
		const connection = this.connectionSending({ address, command, args });
		const signature = signatureOf(connection.phase, command, args);

		if (command === "CLIENT SETNAME") connection.name = args[2] ?? "";
		if (isLibraryVersion(command, args)) connection.handshaking = false;
		connection.phase = phaseAfter(connection.phase, command);

		return { connection: connection.name, signature };
	}

	/** A handshake command on an address whose connection finished its own handshake opens a new connection there, since a closed connection's address may be reused. */
	private connectionSending({
		address,
		command,
		args,
	}: {
		readonly address: string;
		readonly command: string;
		readonly args: readonly string[];
	}): Connection {
		const opensHandshake =
			HANDSHAKE_OPENERS.has(command) || isLibraryVersion(command, args);
		const known = this.connections.get(address);
		if (known !== undefined && (known.handshaking || !opensHandshake))
			return known;

		const connection: Connection = {
			name: "",
			phase: "plain",
			handshaking: opensHandshake,
		};
		this.connections.set(address, connection);

		return connection;
	}
}

function commandName(args: readonly string[]): string {
	const command = (args[0] ?? "").toUpperCase();
	const subcommand = args[1];
	if (!WITH_SUBCOMMAND.has(command) || subcommand === undefined) return command;

	return `${command} ${subcommand.toUpperCase()}`;
}

/** node-redis ends every handshake's setup with `CLIENT SETINFO LIB-VER`, named or not, so it opens the handshake of a connection that sends no name. */
function isLibraryVersion(command: string, args: readonly string[]): boolean {
	return command === "CLIENT SETINFO" && args[2]?.toUpperCase() === "LIB-VER";
}

function phaseAfter(phase: Phase, command: string): Phase {
	switch (command) {
		case "WATCH":
			return "watched";
		case "MULTI":
			return "queued";
		case "EXEC":
		case "DISCARD":
		case "UNWATCH":
			return "plain";
		default:
			return phase;
	}
}

function signatureOf(
	phase: Phase,
	command: string,
	args: readonly string[],
): string {
	const keyKind = args.flatMap((arg) => KEY_KIND.exec(arg)?.[1] ?? [])[0];

	return [
		phase === "plain" ? undefined : phase,
		command,
		keyKind,
		modeOf(command, args),
	]
		.filter((part) => part !== undefined)
		.join(" ");
}

function modeOf(command: string, args: readonly string[]): string | undefined {
	switch (command) {
		case "XADD":
			return entryIdOf(args);
		case "XCLAIM":
			return args.at(-1)?.toUpperCase() === "JUSTID" ? "JUSTID" : undefined;
		case "XPENDING":
			return pendingFormOf(args);
		case "SET":
			return args.slice(3).some((arg) => arg.toUpperCase() === "NX")
				? "NX"
				: undefined;
		default:
			return undefined;
	}
}

/** The id an `XADD` asks for, read past its `NOMKSTREAM` and trim options: "*" for one the server picks. */
function entryIdOf(args: readonly string[]): string | undefined {
	let at = 2;
	if (args[at]?.toUpperCase() === "NOMKSTREAM") at += 1;
	if (["MAXLEN", "MINID"].includes(args[at]?.toUpperCase() ?? "")) {
		at += 1;
		if (args[at] === "=" || args[at] === "~") at += 1;
		at += 1;
		if (args[at]?.toUpperCase() === "LIMIT") at += 2;
	}

	return args[at];
}

function pendingFormOf(args: readonly string[]): string {
	if (args.length === 3) return "summary";
	if (args[3]?.toUpperCase() === "IDLE") return "IDLE";

	return "range";
}
