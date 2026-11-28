import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import { NatsSession } from "./nats-session";

type Context = Awaited<ReturnType<NatsSession["nc"]["context"]>>;
const writers = new WeakMap<Socket, string>();

export function parkingWriter(session: NatsSession) {
	const socket = session.requests.connectedSocket();
	let token = writers.get(socket);
	if (!token) {
		token = randomUUID();
		writers.set(socket, token);
	}
	return token;
}

function matches(pattern: string, subject: string) {
	const parts = subject.split(".");
	const tokens = pattern.split(".");
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] === ">") return i === tokens.length - 1 && i < parts.length;
		if (i >= parts.length || (tokens[i] !== "*" && tokens[i] !== parts[i]))
			return false;
	}
	return tokens.length === parts.length;
}

/** Read the native server's authorization decision inputs on the current worker socket. */
export async function canWriteParking(
	session: NatsSession,
	subject: string,
	timeout: number,
) {
	const socket = session.requests.connectedSocket();
	const msg = await session.control.request("$SYS.REQ.USER.INFO", undefined, {
		timeout,
	});
	const context = msg.json<Context>();
	if (
		session.requests.connectedSocket() !== socket ||
		!session.nc.info ||
		context.server?.id !== session.nc.info.server_id ||
		!context.data ||
		typeof context.data.user !== "string" ||
		typeof context.data.account !== "string"
	)
		return false;
	const permission = context.data.permissions?.publish;
	if (!permission) return true;
	return (
		!permission.deny?.some((p) => matches(p, subject)) &&
		(permission.allow === undefined ||
			permission.allow.some((p) => matches(p, subject)))
	);
}
