import { TopologyWriteRefusedError } from "@joaofnds/flume";
import { ErrorReply } from "redis";

const PERMANENT_REPLIES: ReadonlySet<string> = new Set([
	"NOPERM",
	"NOGROUP",
	"WRONGTYPE",
]);

const REFUSED_CREDENTIALS: ReadonlySet<string> = new Set([
	"WRONGPASS",
	"NOAUTH",
	"NOPERM",
]);

export function isErrorCode(error: unknown, code: string): boolean {
	return error instanceof ErrorReply && replyCode(error) === code;
}

export function isPermanentReply(error: unknown): boolean {
	return error instanceof ErrorReply && PERMANENT_REPLIES.has(replyCode(error));
}

export function isCredentialRefusal(error: unknown): boolean {
	return (
		error instanceof ErrorReply && REFUSED_CREDENTIALS.has(replyCode(error))
	);
}

export async function refusedForMemory<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch (cause) {
		if (isErrorCode(cause, "OOM"))
			throw new TopologyWriteRefusedError("memory", cause);

		throw cause;
	}
}

function replyCode(error: ErrorReply): string {
	return error.message.split(" ", 1)[0] ?? "";
}
