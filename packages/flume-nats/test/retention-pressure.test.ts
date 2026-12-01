import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { RecordingProbeLogger } from "@joaofnds/flume-test-support";
import { addressFor } from "../src/nats-address";
import { MAX_PURGE_SPAN, NatsSettlementEvidence } from "../src/nats-retention";
import { NatsRetentionOperator } from "../src/nats-retention-operator";
import { NatsTopology } from "../src/nats-topology";
import { NatsTopologyOperator } from "../src/nats-topology-operator";
import { NatsHarness } from "./support/nats-harness";

const HOST_CONFIRMS_THE_NATIVE_FLOOR: NatsSettlementEvidence = {
	async confirmedThrough(range) {
		return range.lastSequence;
	},
};

const HOST_CONFIRMS_NOTHING: NatsSettlementEvidence = {
	async confirmedThrough() {
		return undefined;
	},
};

const EVIDENCE_FAILURE = new Error("evidence store unavailable");

const HOST_EVIDENCE_FAILS: NatsSettlementEvidence = {
	async confirmedThrough() {
		throw EVIDENCE_FAILURE;
	},
};

interface PressureSetup {
	readonly evidence?: NatsSettlementEvidence;
	readonly liveBytes?: number;
	readonly subscriptions?: readonly string[];
}

class PressureFixture {
	private constructor(
		readonly harness: NatsHarness,
		readonly topology: NatsTopology,
		readonly logger: RecordingProbeLogger,
		private readonly journal: DeploymentJournal,
		private readonly evidence: NatsSettlementEvidence,
		private readonly dir: string,
	) {}

	static async start(harness: NatsHarness, setup: PressureSetup = {}) {
		const dir = await mkdtemp(join(tmpdir(), "flume-nats-pressure-"));
		const journal = DeploymentJournal.create(join(dir, "journal"), "nats");
		const manifest = new TopologyManifest({
			generation: crypto.randomUUID(),
			topics: [
				{
					name: "jobs",
					subscriptions: (setup.subscriptions ?? ["account", "audit"]).map(
						(name) => ({ name, startFrom: "beginning" as const }),
					),
				},
			],
		});
		const options = {
			profile: "single-node-test" as const,
			liveBytes: setup.liveBytes ?? 8192,
			parkingBytes: 1024 * 1024,
		};
		const registration = await new NatsTopologyOperator(
			journal,
			harness.jsm,
			manifest,
			options,
		).provision();
		return new PressureFixture(
			harness,
			new NatsTopology(manifest, registration, options),
			new RecordingProbeLogger(),
			journal,
			setup.evidence ?? HOST_CONFIRMS_THE_NATIVE_FLOOR,
			dir,
		);
	}

	operator(pressureThreshold?: number) {
		return new NatsRetentionOperator(
			this.journal,
			this.harness.jsm,
			this.topology,
			this.evidence,
			{ logger: this.logger, pressureThreshold },
		);
	}

	get topic() {
		return this.topology.manifest.topics[0].topic;
	}

	get revision() {
		return this.journal.status().revision;
	}

	private get stream() {
		return this.topology.streamReceipt(this.topic).stream;
	}

	async publish() {
		const { subject } = addressFor(
			this.topic,
			this.topology.manifest.generation,
		);
		return this.harness.js.publish(subject, "x".repeat(64));
	}

	async info() {
		return this.harness.jsm.streams.info(this.stream);
	}

	async fillTo(fraction: number) {
		for (;;) {
			const { config, state } = await this.harness.jsm.streams.info(
				this.stream,
			);
			if (state.bytes >= config.max_bytes * fraction) return;
			await this.publish();
		}
	}

	async publishMany(count: number) {
		for (let sent = 0; sent < count; sent++) await this.publish();
	}

	async settle(name: string, through = Number.MAX_SAFE_INTEGER) {
		const member = this.topology.manifest
			.partition(this.topic)
			.subscriptions.find((m) => m.name === name);
		if (!member) throw new Error(`no member ${name}`);
		const { durable } = this.topology.consumerReceipt(member);
		const consumer = await this.harness.js.consumers.get(this.stream, durable);
		for (;;) {
			const { num_pending, ack_floor } = await consumer.info();
			const remaining = Math.min(num_pending, through - ack_floor.stream_seq);
			if (remaining <= 0) return;
			const batch = await consumer.fetch({
				max_messages: Math.min(remaining, 500),
				expires: 5000,
			});
			for await (const msg of batch) await msg.ackAck();
		}
	}

	async [Symbol.asyncDispose]() {
		await rm(this.dir, { recursive: true });
	}
}

describe("NatsRetentionOperator", () => {
	describe("purge", () => {
		describe("when the topic has no members", () => {
			it("refuses it", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness, {
					subscriptions: [],
				});
				await fixture.publish();

				const purge = fixture.operator().purge(fixture.topic, fixture.revision);

				await expect(purge).rejects.toMatchObject({
					name: "TopologyMismatchError",
					field: "nats.retention",
					requirement: "at least one registered member",
				});
			});
		});
	});

	describe("pressure", () => {
		it("names the member whose unsettled messages hold a stream past the threshold", async () => {
			await using harness = await NatsHarness.start();
			await using fixture = await PressureFixture.start(harness);
			await fixture.fillTo(0.75);
			await fixture.settle("account");
			const { messages } = (await fixture.info()).state;

			const pressure = await fixture.operator().pressure(fixture.topic);

			expect(pressure).toMatchObject({
				high: true,
				purgeable: 0,
				limit: { kind: "member", subscription: "audit" },
				members: [
					{ subscription: "account", unsettled: 0 },
					{ subscription: "audit", unsettled: messages },
				],
			});
			expect(fixture.logger.linesAt("error")).toMatchObject([
				{
					event: "flume.retention.stream_pressure",
					fields: { limit: { kind: "member", subscription: "audit" } },
				},
			]);
			expect(await fixture.publish()).toMatchObject({ duplicate: false });
		});

		it("reports the settled prefix as purgeable when every member has caught up", async () => {
			await using harness = await NatsHarness.start();
			await using fixture = await PressureFixture.start(harness);
			await fixture.fillTo(0.75);
			await fixture.settle("account");
			await fixture.settle("audit");
			const { messages } = (await fixture.info()).state;

			const pressure = await fixture.operator().pressure(fixture.topic);

			expect(pressure).toMatchObject({
				high: true,
				purgeable: messages,
				limit: { kind: "none" },
			});
		});

		it("leaves the purgeable prefix in the stream", async () => {
			await using harness = await NatsHarness.start();
			await using fixture = await PressureFixture.start(harness);
			await fixture.fillTo(0.75);
			await fixture.settle("account");
			await fixture.settle("audit");
			const { first_seq, messages } = (await fixture.info()).state;

			await fixture.operator().pressure(fixture.topic);

			expect((await fixture.info()).state).toMatchObject({
				first_seq,
				messages,
			});
		});

		describe("when the stream is below the threshold", () => {
			it("reports it not high and logs nothing", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness);
				await fixture.fillTo(0.5);

				const pressure = await fixture.operator().pressure(fixture.topic);

				expect(pressure.high).toBe(false);
				expect(fixture.logger.lines).toEqual([]);
			});
		});

		describe("when a threshold is stated", () => {
			it("reports a stream at exactly that level as high", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness);
				await fixture.fillTo(0.5);
				const { state, config } = await fixture.info();
				const threshold = state.bytes / config.max_bytes;

				const pressure = await fixture
					.operator(threshold)
					.pressure(fixture.topic);

				expect(pressure).toMatchObject({ level: threshold, high: true });
			});
		});

		describe("when the host has not confirmed a caught-up member's settlements", () => {
			it("names that member's evidence as the limit", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness, {
					evidence: HOST_CONFIRMS_NOTHING,
				});
				await fixture.fillTo(0.75);
				await fixture.settle("account");
				await fixture.settle("audit");

				const pressure = await fixture.operator().pressure(fixture.topic);

				expect(pressure).toMatchObject({
					purgeable: 0,
					limit: { kind: "evidence", subscription: "account" },
				});
			});
		});

		describe("when the settled prefix is longer than one purge call removes", () => {
			it("names the per-call span as the limit", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness, {
					liveBytes: 1024 * 1024,
				});
				await fixture.publishMany(MAX_PURGE_SPAN + 1);
				await fixture.settle("account");
				await fixture.settle("audit");

				const pressure = await fixture.operator().pressure(fixture.topic);

				expect(pressure).toMatchObject({
					purgeable: MAX_PURGE_SPAN,
					limit: { kind: "span" },
				});
			});
		});

		describe("when a member's floor is exactly at the per-call span", () => {
			it("names that member as the limit", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness, {
					liveBytes: 1024 * 1024,
				});
				await fixture.publishMany(MAX_PURGE_SPAN + 1);
				await fixture.settle("account", MAX_PURGE_SPAN);
				await fixture.settle("audit");

				const pressure = await fixture.operator().pressure(fixture.topic);

				expect(pressure).toMatchObject({
					purgeable: MAX_PURGE_SPAN,
					limit: { kind: "member", subscription: "account" },
				});
			});
		});

		describe("when the host's evidence read fails", () => {
			it("logs the high stream and rejects with that failure", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness, {
					evidence: HOST_EVIDENCE_FAILS,
				});
				await fixture.fillTo(0.75);
				await fixture.settle("account");

				const pressure = fixture.operator().pressure(fixture.topic);

				await expect(pressure).rejects.toBe(EVIDENCE_FAILURE);
				expect(fixture.logger.linesAt("error")).toMatchObject([
					{
						event: "flume.retention.stream_pressure",
						fields: { high: true, error: EVIDENCE_FAILURE.message },
					},
				]);
			});

			it("logs nothing below the threshold", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness, {
					evidence: HOST_EVIDENCE_FAILS,
				});
				await fixture.fillTo(0.5);
				await fixture.settle("account");

				const pressure = fixture.operator().pressure(fixture.topic);

				await expect(pressure).rejects.toBe(EVIDENCE_FAILURE);
				expect(fixture.logger.lines).toEqual([]);
			});
		});

		describe("when the topic has no members", () => {
			it("reports nothing purgeable", async () => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness, {
					subscriptions: [],
				});
				await fixture.fillTo(0.75);

				const pressure = await fixture.operator().pressure(fixture.topic);

				expect(pressure).toMatchObject({
					high: true,
					purgeable: 0,
					limit: { kind: "unsubscribed" },
					members: [],
				});
			});
		});

		describe("when the threshold is not a fraction between 0 and 1", () => {
			it.each([0, 1, Number.NaN])("refuses %p", async (threshold) => {
				await using harness = await NatsHarness.start();
				await using fixture = await PressureFixture.start(harness);

				expect(() => fixture.operator(threshold)).toThrow(
					expect.objectContaining({
						name: "InvalidFlumeConfigurationError",
						field: "nats.retention.pressureThreshold",
						requirement: "a fraction above 0 and below 1",
					}),
				);
			});
		});
	});
});
