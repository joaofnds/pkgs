import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	Broker,
	DeadLetter,
	Envelope,
	JsonCodec,
	RetryPolicy,
	SystemClock,
} from "@joaofnds/flume";
import { DeliveryLedger } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";

interface EvidenceBroker extends Broker {
	close(): Promise<void>;
}

interface EvidenceControls {
	readonly seed: number;
	readonly topic: string;
	readonly quietFor: number;
	readonly observationTimeoutMs?: number;
	open(phase: "initial" | "restart"): Promise<EvidenceBroker>;
	cut(): void;
	settled(destination: LedgerDestination): Promise<boolean>;
	parking(
		destination: LedgerDestination,
	): Promise<readonly { id: string; body: Uint8Array }[]>;
}

export async function deliveryEvidenceScenario(
	controls: EvidenceControls,
): Promise<void> {
	const ledger = new DeliveryLedger();
	const codec = new JsonCodec();
	const directory = await mkdtemp(join(tmpdir(), "flume-ledger-"));
	const journal = join(directory, "commits");
	const normal = `commit-${controls.seed}`;
	const poison = `park-${controls.seed}`;
	const beforeAck = controls.seed % 2 !== 0;
	const interrupted = `interrupted-${controls.seed}`;
	const keys = beforeAck ? [poison, normal] : [normal, poison];
	const release = Promise.withResolvers<void>();
	let held = false;
	const brokers: EvidenceBroker[] = [];
	const hosts: ReturnType<DeliveryLedger["instance"]>[] = [];

	async function open(phase: "initial" | "restart") {
		const broker = await controls.open(phase);
		brokers.push(broker);
		const app = ledger.instance({
			namespace: "ledger",
			broker,
			codec,
			clock: new SystemClock(),
		});
		hosts.push(app);

		const destination = app.subscribe(controls.topic, "receipt", {
			retry: new RetryPolicy({ maxAttempts: 2 }),
			handler: {
				async handle(event): Promise<void> {
					if (event.topic.name !== controls.topic)
						throw new Error("unexpected topic");

					const payload = event.payload;
					if (
						typeof payload === "object" &&
						payload !== null &&
						"ledgerKey" in payload &&
						payload.ledgerKey === poison
					) {
						throw new Error("seeded handler refusal");
					}
					const key =
						typeof payload === "object" &&
						payload !== null &&
						"ledgerKey" in payload &&
						payload.ledgerKey === interrupted
							? interrupted
							: normal;
					assert.deepEqual(payload, {
						ledgerTopic: controls.topic,
						ledgerKey: key,
					});
					if (key === interrupted && phase === "initial") {
						held = true;
						await release.promise;
						throw new Error("initial callback interrupted before settlement");
					}

					await appendFile(journal, `${key}\n`, { flush: true });
				},
			},
		});
		await app.flume.start();

		return { app, broker, destination };
	}

	let stopped: PromiseSettledResult<void>[] = [];
	try {
		await writeFile(journal, "");
		const { app, broker, destination } = await open("initial");
		for (const key of keys) {
			await app.emit(controls.topic, key, { allowRedelivery: key === poison });
		}
		await waitForEvidence(controls.observationTimeoutMs ?? 4000, async () => {
			const contents = await readFile(journal, "utf8");
			return (
				contents.length > 0 &&
				(await controls.parking(destination)).length > 0 &&
				(await controls.settled(destination))
			);
		});

		if (beforeAck) {
			await app.emit(controls.topic, interrupted, { allowRedelivery: true });
			await waitForEvidence(
				controls.observationTimeoutMs ?? 4000,
				async () => held,
			);
			assert.equal(await controls.settled(destination), false);
		}
		controls.cut();
		await withinDeadline(() => app.flume.stop(), 2000, "initial Flume stop");
		await withinDeadline(() => broker.close(), 2000, "initial broker close");
		release.resolve();
		await open("restart");
		if (beforeAck) {
			await waitForEvidence(controls.observationTimeoutMs ?? 4000, async () => {
				const contents = await readFile(journal, "utf8");
				return (
					contents.includes(interrupted) &&
					(await controls.settled(destination))
				);
			});
		}

		await observeStored(destination);
		await ledger.verify({
			within: controls.quietFor + 2000,
			quietFor: controls.quietFor,
		});
		await observeStored(destination);
		await ledger.verify({ within: 0 });
		assert.deepEqual(ledger.counts(destination, normal), {
			deliveries: 1,
			effects: 1,
			parking: 0,
		});
		assert.deepEqual(ledger.counts(destination, poison), {
			deliveries: 3,
			effects: 0,
			parking: 1,
		});
		if (beforeAck) {
			assert.deepEqual(ledger.counts(destination, interrupted), {
				deliveries: 2,
				effects: 1,
				parking: 0,
			});
		}
		assert.equal(await controls.settled(destination), true);
	} finally {
		release.resolve();
		stopped = await Promise.allSettled(
			hosts.map(({ flume }) =>
				withinDeadline(() => flume.stop(), 2000, "Flume stop"),
			),
		);
		try {
			await Promise.all(
				brokers.map((broker) =>
					withinDeadline(() => broker.close(), 2000, "broker close"),
				),
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}

	for (const result of stopped) {
		if (result.status === "rejected") throw result.reason;
	}

	async function observeStored(destination: LedgerDestination): Promise<void> {
		const commits = (await readFile(journal, "utf8")).trim().split("\n");
		assert.deepEqual(
			commits.toSorted(),
			(beforeAck ? [normal, interrupted] : [normal]).sort(),
		);
		for (const [record, key] of commits.entries()) {
			ledger.observe({
				kind: "effect",
				destination,
				key,
				recordId: String(record),
			});
		}
		const parking = await controls.parking(destination);
		assert.equal(parking.length, 1);
		for (const { id, body } of parking) {
			const payload = codec.decode(
				Envelope.parse(DeadLetter.parse(body).body).payload,
			);
			assert.deepEqual(payload, {
				ledgerTopic: controls.topic,
				ledgerKey: poison,
			});
			ledger.observe({
				kind: "parking",
				destination,
				key: poison,
				recordId: id,
			});
		}
	}
}

async function waitForEvidence(
	timeoutMs: number,
	check: () => Promise<boolean>,
): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	await withinDeadline(
		async (signal) => {
			while (!signal.aborted) {
				const ready = await check();
				if (performance.now() > deadline)
					throw new Error("late settlement evidence");
				if (ready) return;
				await sleep(10, undefined, { signal });
			}
		},
		timeoutMs,
		"settlement evidence",
	);
}

async function withinDeadline<T>(
	action: (signal: AbortSignal) => Promise<T>,
	ms: number,
	label: string,
): Promise<T> {
	const timer = new AbortController();

	try {
		return await Promise.race([
			action(timer.signal),
			sleep(ms, undefined, { signal: timer.signal }).then(() => {
				throw new Error(`${label} exceeded its deadline`);
			}),
		]);
	} finally {
		timer.abort();
	}
}
