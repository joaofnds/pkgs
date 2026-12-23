import { EventEmitter } from "node:events";
import { ErrorReply } from "redis";
import { LinkedConnection } from "../redis-link";

const PRIMARY = "# Replication\r\nrole:master\r\n";
const REPLICA = "# Replication\r\nrole:slave\r\nslave_read_only:1\r\n";
const WRITABLE_REPLICA = "# Replication\r\nrole:slave\r\nslave_read_only:0\r\n";

/**
 * A driver client that never dials again on its own, connected to a server
 * that answers each dial, ping and check of its role as told. As the driver does, it refuses to
 * dial while it is open, and a dial whose socket opens after `destroy()`
 * becomes ready all the same.
 */
export class FakeRedisClient extends EventEmitter implements LinkedConnection {
	isReady = false;
	dials = 0;
	pings = 0;
	checks = 0;
	socketOpen = false;
	private isOpen = false;
	private readonly refusals: Error[] = [];
	private held?: PromiseWithResolvers<void>;
	private answer: "reply" | "silence" | "refusal" = "reply";
	private answerOnceOpen: "reply" | "silence" = "reply";
	private handshake: "reply" | "silence" = "reply";
	private replication = PRIMARY;
	private readonly unanswered: PromiseWithResolvers<void>[] = [];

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

	/** Leaves what this connection sends unanswered, until a new dial opens another. */
	fallSilent(): void {
		this.answer = "silence";
	}

	/** Leaves what every later connection sends unanswered. */
	fallSilentOnceOpen(): void {
		this.answerOnceOpen = "silence";
	}

	/** Leaves the handshake of every later dial unanswered. */
	fallSilentInHandshakes(): void {
		this.handshake = "silence";
	}

	/** Answers every later ping and check of this connection with an error. */
	refuseCommands(): void {
		this.answer = "refusal";
	}

	/** Answers everything still waiting, and each ping and check from now on. */
	answerAgain(): void {
		this.answer = "reply";
		for (const { resolve } of this.unanswered.splice(0)) resolve();
	}

	/** Makes the server a replica, as a failover does to the primary it replaces. */
	demote(options: { readonly writable: boolean } = { writable: false }): void {
		this.replication = options.writable ? WRITABLE_REPLICA : REPLICA;
	}

	promote(): void {
		this.replication = PRIMARY;
	}

	async ping(): Promise<string> {
		this.pings += 1;
		await this.answered();
		return "PONG";
	}

	async info(section: string): Promise<string> {
		if (section !== "replication") throw new Error(`no ${section} section`);

		this.checks += 1;
		await this.answered();
		return this.replication;
	}

	private answered(): Promise<void> {
		if (this.answer === "reply") return Promise.resolve();
		if (this.answer === "refusal")
			return Promise.reject(
				new ErrorReply("BUSY Redis is busy running a script"),
			);

		return this.leftUnanswered();
	}

	private leftUnanswered(): Promise<void> {
		const waiting = Promise.withResolvers<void>();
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
		this.answer = this.answerOnceOpen;
		this.emit("connect");
		if (!this.socketOpen) throw new Error("Socket closed unexpectedly");
		if (this.handshake === "silence") await this.leftUnanswered();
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
