import { EventEmitter } from "node:events";
import { ErrorReply } from "redis";
import { LinkedConnection } from "../redis-link";

/**
 * A driver client that never dials again on its own, connected to a server
 * that answers each dial and ping as told. As the driver does, it refuses to
 * dial while it is open, and a dial whose socket opens after `destroy()`
 * becomes ready all the same.
 */
export class FakeRedisClient extends EventEmitter implements LinkedConnection {
	isReady = false;
	dials = 0;
	pings = 0;
	socketOpen = false;
	private isOpen = false;
	private readonly refusals: Error[] = [];
	private held?: PromiseWithResolvers<void>;
	private answer: "pong" | "silence" | "refusal" = "pong";
	private readonly unanswered: PromiseWithResolvers<unknown>[] = [];

	async connect(): Promise<void> {
		if (this.isOpen) throw new Error("Socket already opened");

		this.isOpen = true;
		this.dials += 1;
		try {
			await this.open();
		} catch (cause) {
			this.fail(cause);
			throw cause;
		}
		this.isReady = true;
		this.emit("ready");
	}

	destroy(): void {
		this.isOpen = false;
		if (!this.socketOpen) return;

		this.disconnect(new Error("destroyed"));
		this.emit("end");
	}

	/** Refuses the next dials, one with each cause. */
	refuseDials(...causes: readonly Error[]): void {
		this.refusals.push(...causes);
	}

	/** Holds the next dial before its socket opens. */
	holdDial(): PromiseWithResolvers<void> {
		this.held = Promise.withResolvers<void>();
		return this.held;
	}

	/** Breaks the connection the way a reset socket does. */
	drop(cause: Error = new Error("socket closed")): void {
		this.disconnect(cause);
		this.isOpen = false;
		this.emit("error", cause);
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

	private async open(): Promise<void> {
		const held = this.held;
		this.held = undefined;
		await held?.promise;
		const refusal = this.refusals.shift();
		if (refusal) throw refusal;

		this.socketOpen = true;
		this.emit("connect");
		if (!this.socketOpen) throw new Error("Socket closed unexpectedly");
	}

	private fail(cause: unknown): void {
		if (!this.isOpen) return;

		this.isOpen = false;
		this.emit("error", cause);
	}

	private disconnect(cause: Error): void {
		this.isReady = false;
		this.socketOpen = false;
		for (const { reject } of this.unanswered.splice(0)) reject(cause);
	}
}
