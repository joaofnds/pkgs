import { EventEmitter } from "node:events";
import { ErrorReply } from "redis";
import { WatchedConnection } from "../redis-liveness";

/** One connection to a server that can stop answering. Like the driver's client, it connects at once and refuses to while it is still open. */
export class FakeRedisServerLink
	extends EventEmitter
	implements WatchedConnection
{
	isReady = false;
	dials = 0;
	pings = 0;
	private answer: "pong" | "silence" | "refusal" = "pong";
	private readonly unanswered: PromiseWithResolvers<unknown>[] = [];

	async connect(): Promise<void> {
		if (this.isReady) throw new Error("Socket already opened");

		this.dials += 1;
		this.isReady = true;
		this.emit("ready");
	}

	destroy(): void {
		this.disconnect(new Error("destroyed"));
		this.emit("end");
	}

	/** Breaks the connection the way a reset socket does. */
	drop(): void {
		this.disconnect(new Error("socket closed"));
	}

	fallSilent(): void {
		this.answer = "silence";
	}

	refusePings(): void {
		this.answer = "refusal";
	}

	/** Answers every ping still waiting, and each one from now on. */
	answerAgain(): void {
		this.answer = "pong";
		for (const { resolve } of this.unanswered.splice(0)) resolve("PONG");
	}

	ping(): Promise<unknown> {
		this.pings += 1;
		if (this.answer === "pong") return Promise.resolve("PONG");
		if (this.answer === "refusal")
			return Promise.reject(
				new ErrorReply("NOPERM this user has no permissions to run 'ping'"),
			);

		const waiting = Promise.withResolvers<unknown>();
		this.unanswered.push(waiting);
		return waiting.promise;
	}

	private disconnect(cause: Error): void {
		this.isReady = false;
		for (const { reject } of this.unanswered.splice(0)) reject(cause);
	}
}
