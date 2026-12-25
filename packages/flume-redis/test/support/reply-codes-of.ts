import { ErrorReply } from "redis";

export function replyCodesOf(failures: readonly unknown[]): string[] {
	const codes = failures.map((cause) =>
		cause instanceof ErrorReply ? cause.message.split(" ", 1)[0] : cause,
	);
	return Array.from(new Set(codes)).map(String);
}
