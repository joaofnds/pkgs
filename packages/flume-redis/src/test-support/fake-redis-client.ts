import { EventEmitter } from "node:events";

import { ErrorReply } from "redis";

import { LinkedConnection } from "../redis-link";

const PRIMARY = "# Replication\r\nrole:master\r\n";
const REPLICA = "# Replication\r\nrole:slave\r\nslave_read_only:1\r\n";
const WRITABLE_REPLICA = "# Replication\r\nrole:slave\r\nslave_read_only:0\r\n";
const LOADED = "# Persistence\r\nloading:0\r\n";
const LOADING = "# Persistence\r\nloading:1\r\n";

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
	private persistence = LOADED;
	private readonly unanswered: PromiseWithResolvers<void>[] = [];

	reset(): void {
		this.removeAllListeners();
		this.isReady = false;
		this.dials = 0;
		this.pings = 0;
		this.checks = 0;
		this.socketOpen = false;
		this.isOpen = false;
		this.refusals.length = 0;
		this.held = undefined;
		this.answer = "reply";
		this.answerOnceOpen = "reply";
		this.handshake = "reply";
		this.replication = PRIMARY;
		this.persistence = LOADED;
		this.unanswered.length = 0;
	}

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

	refuseDials(...causes: readonly Error[]): void {
		this.refusals.push(...causes);
	}

	holdDial(): PromiseWithResolvers<void> {
		this.held = Promise.withResolvers<void>();
		return this.held;
	}

	drop(cause: Error = new Error("socket closed")): void {
		this.disconnect(cause);
		this.isOpen = false;
		this.emit("error", cause);
	}

	fallSilent(): void {
		this.answer = "silence";
	}

	fallSilentOnceOpen(): void {
		this.answerOnceOpen = "silence";
	}

	fallSilentInHandshakes(): void {
		this.handshake = "silence";
	}

	refuseCommands(): void {
		this.answer = "refusal";
	}

	answerAgain(): void {
		this.answer = "reply";
		for (const command of this.unanswered.splice(0)) command.resolve();
	}

	demote(options: { readonly writable: boolean } = { writable: false }): void {
		this.replication = options.writable ? WRITABLE_REPLICA : REPLICA;
	}

	promote(): void {
		this.replication = PRIMARY;
	}

	startLoading(): void {
		this.persistence = LOADING;
	}

	finishLoading(): void {
		this.persistence = LOADED;
	}

	async ping(): Promise<string> {
		this.pings += 1;
		await this.answered();

		return "PONG";
	}

	async info(section: string): Promise<string> {
		await this.answered();

		if (section === "persistence") return this.persistence;

		if (section !== "replication") throw new Error(`no ${section} section`);

		this.checks += 1;

		return this.replication;
	}

	private answered(): Promise<void> {
		if (this.answer === "reply") return Promise.resolve();

		if (this.answer === "refusal") {
			return Promise.reject(
				new ErrorReply("BUSY Redis is busy running a script"),
			);
		}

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

		for (const command of this.unanswered.splice(0)) command.reject(cause);
	}
}
