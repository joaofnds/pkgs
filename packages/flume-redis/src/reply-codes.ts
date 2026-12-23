import { ErrorReply } from "redis";
import { TransactionContendedError } from "./transaction-contended-error";

const PASSING_REPLIES: ReadonlySet<string> = new Set([
	"LOADING",
	"BUSY",
	"MASTERDOWN",
	"READONLY",
	"NOREPLICAS",
	"MISCONF",
]);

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

export function clearsByItself(error: unknown): boolean {
	return (
		error instanceof TransactionContendedError ||
		(error instanceof ErrorReply && PASSING_REPLIES.has(replyCode(error)))
	);
}

export function isPermanentReply(error: unknown): boolean {
	return error instanceof ErrorReply && PERMANENT_REPLIES.has(replyCode(error));
}

export function isCredentialRefusal(error: unknown): boolean {
	return (
		error instanceof ErrorReply && REFUSED_CREDENTIALS.has(replyCode(error))
	);
}

function replyCode(error: ErrorReply): string {
	return error.message.split(" ", 1)[0] ?? "";
}
