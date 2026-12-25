import { createClient } from "redis";
import { until } from "./until";

const LAST_POSSIBLE_ID = `${2n ** 64n - 1n}-${2n ** 64n - 1n}`;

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

	/** Adds an event and waits until the app has received it. */
	async addDelivered(fields: Record<string, string>, { id = "*" } = {}) {
		const added = await this.add(fields, { id });
		await this.untilDelivered(added);

		return added;
	}

	async addMany(count: number, fields: Record<string, string>) {
		await Promise.all(Array.from({ length: count }, () => this.add(fields)));
	}

	async payloads() {
		const entries = await this.client.xRange(this.stream, "-", "+");

		return entries?.map(({ message }) => message.payload);
	}

	async acknowledge(id: string) {
		await this.client.xAck(this.stream, this.group, id);
	}

	async deliveries(id: string) {
		const [{ deliveriesCounter }] = await this.pending(id);

		return deliveriesCounter;
	}

	async isPending(id: string) {
		const pending = await this.pending(id);

		return pending.length > 0;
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

	/** Waits until Redis has no connection of the app called `name`. */
	async untilDisconnected(name: string) {
		await until(async () => {
			const clients = await this.client.clientList();

			return clients.every((client) => client.name !== name);
		});
	}

	/** Waits until a connection of the app called `name` waits for an event. */
	async untilReadBegins(name: string) {
		await until(() => this.isReading(name));
	}

	/** Waits until no connection of the app called `name` waits for an event. */
	async untilReadEnds(name: string) {
		await until(async () => {
			const isReading = await this.isReading(name);

			return !isReading;
		});
	}

	private async isReading(name: string) {
		const clients = await this.client.clientList();

		return clients.some(
			(client) => client.name === name && client.flags.includes("b"),
		);
	}

	private async untilDelivered(id: string) {
		await until(() => this.isPending(id));
	}

	private async pending(id: string) {
		return this.client.xPendingRange(this.stream, this.group, id, id, 1);
	}

	/** Claims an event the way another instance of the app does. */
	async claimElsewhere(id: string) {
		await this.client.xClaimJustId(
			this.stream,
			this.group,
			`${this.consumer}-elsewhere`,
			0,
			id,
		);
	}

	/** Leaves an event as an instance does that got it last and then stopped. */
	async abandon(
		id: string,
		{ deliveries, idle }: { deliveries: number; idle: number },
	) {
		await this.client.xClaimJustId(
			this.stream,
			this.group,
			`${this.consumer}-elsewhere`,
			0,
			id,
			{ IDLE: idle, RETRYCOUNT: deliveries },
		);
	}

	async removeGroup() {
		await this.client.xGroupDestroy(this.stream, this.group);
	}

	async removeStream() {
		await this.client.del(this.stream);
	}

	async replaceStream() {
		await this.client.set(this.stream, "not a stream");
	}

	async addDeadLetter(id: string, fields: Record<string, string>) {
		await this.client.xAdd(this.deadStream, id, fields);
	}

	async addDeadLetters(count: number) {
		await Promise.all(
			Array.from({ length: count }, (_, index) =>
				this.addDeadLetter(`1-${index + 1}`, { payload: `old ${index + 1}` }),
			),
		);
	}

	async deadPayloads() {
		const letters = await this.deadLetters();

		return letters?.map(({ fields }) => fields.payload);
	}

	async deadLetters() {
		const entries = await this.client.xRange(this.deadStream, "-", "+");

		return entries?.map(({ id, message }) => ({ id, fields: { ...message } }));
	}

	/** Makes Redis refuse every later dead letter, because no higher id is left. */
	async refuseDeadLetters() {
		await this.addDeadLetter(LAST_POSSIBLE_ID, { payload: "last" });
	}

	async acceptDeadLetters() {
		await this.client.del(this.deadStream);
	}
}
