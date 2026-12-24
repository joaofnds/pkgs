import { setInterval } from "node:timers/promises";
import { createClient } from "redis";

const DEADLINE_MS = 3000;
const POLL_MS = 10;

export class StreamDriver {
	private readonly client = createClient({
		url: process.env.WORKSPACE_TEST_BROKER_URLS,
	});
	private readonly stream: string;
	private readonly deadStream: string;
	private readonly group: string;
	private readonly consumer: string;

	constructor({
		stream,
		group,
		consumer,
	}: {
		stream: string;
		group: string;
		consumer: string;
	}) {
		this.stream = stream;
		this.deadStream = `dead:${stream}`;
		this.group = group;
		this.consumer = consumer;
	}

	async connect() {
		await this.client.connect();
	}

	async disconnect() {
		await this.client.close();
	}

	async add(fields: Record<string, string>, { id = "*" } = {}) {
		return this.client.xAdd(this.stream, id, fields);
	}

	async addDelivered(count: number) {
		const ids = await Promise.all(
			Array.from({ length: count }, () => this.add({ payload: "A" })),
		);
		await this.client.xReadGroup(
			this.group,
			this.consumer,
			{ key: this.stream, id: ">" },
			{ COUNT: count },
		);

		return ids[ids.length - 1];
	}

	async payloads() {
		const entries = await this.client.xRange(this.stream, "-", "+");

		return entries?.map(({ message }) => message.payload);
	}

	async acknowledge(id: string) {
		await this.client.xAck(this.stream, this.group, id);
	}

	async deliveries(id: string) {
		const [pending] = await this.pending(id);

		return pending?.deliveriesCounter;
	}

	async leaveIdle(ids: string[], milliseconds: number) {
		await this.client.xClaimJustId(
			this.stream,
			this.group,
			this.consumer,
			0,
			ids,
			{ IDLE: milliseconds },
		);
	}

	async untilDelivered(id: string, times: number) {
		await this.untilPending(
			id,
			(pending) => pending?.deliveriesCounter >= times,
		);
	}

	async untilAcknowledged(id: string) {
		await this.untilPending(id, (pending) => pending === undefined);
	}

	private async untilPending(
		id: string,
		condition: (pending: { deliveriesCounter: number }) => boolean,
	) {
		await this.until(async () => {
			const [pending] = await this.pending(id);

			return condition(pending);
		});
	}

	private async until(condition: () => Promise<boolean>) {
		const signal = AbortSignal.timeout(DEADLINE_MS);

		for await (const _ of setInterval(POLL_MS, undefined, { signal })) {
			if (await condition()) return;
		}
	}

	private async pending(id: string) {
		return this.client.xPendingRange(this.stream, this.group, id, id, 1);
	}

	async removeGroup() {
		await this.client.xGroupDestroy(this.stream, this.group);
	}

	async untilGroupExists() {
		await this.until(async () => {
			const groups = await this.client.xInfoGroups(this.stream);

			return groups.some(({ name }) => name === this.group);
		});
	}

	async removeStream() {
		await this.client.del(this.stream);
	}

	async replaceStream() {
		await this.client.set(this.stream, "not a stream");
	}

	async stall(milliseconds: number) {
		await this.client.clientPause(milliseconds);
	}

	async addDeadLetter(id: string, fields: Record<string, string>) {
		await this.client.xAdd(this.deadStream, id, fields);
	}

	async deadLetters() {
		const entries = await this.client.xRange(this.deadStream, "-", "+");

		return entries?.map(({ id, message }) => ({ id, fields: { ...message } }));
	}

	async refuseDeadLetters() {
		await this.client.set(this.deadStream, "not a stream");
	}

	async acceptDeadLetters() {
		await this.client.del(this.deadStream);
	}
}
