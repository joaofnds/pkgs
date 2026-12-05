import { EventHandler, Flume, MIN_LEASE_MS } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";
import { HolderPause } from "../holder-pause";

interface Run {
	readonly holder: "paused" | "claiming";
	readonly deliveryCount: number;
}

interface PausedHolder {
	readonly pause: HolderPause;
	readonly probe: FakeProbe;
	readonly runs: Collector<Run>;
	finish(outcome: "succeeds" | "fails"): void;
}

function holding(
	holder: Run["holder"],
	runs: Collector<Run>,
	released: Gate,
	fails: () => boolean,
): EventHandler {
	return {
		async handle(event) {
			runs.add({ holder, deliveryCount: event.deliveryCount });
			await released.passed;
			if (fails()) throw new Error("charge declined");
		},
	};
}

async function started(
	fixture: ContractFixture,
	app: Flume,
	handler: EventHandler,
): Promise<void> {
	app.topic(fixture.topic);
	app.on(fixture.topic, "charge", handler, { leaseMs: MIN_LEASE_MS, slots: 1 });
	await app.start();
}

async function pausedWhileAnotherInstanceClaims(
	fixture: ContractFixture,
): Promise<PausedHolder> {
	const pause = fixture.pause();
	const probe = new FakeProbe();
	const runs = fixture.collector<Run>();
	const pausedHolds = fixture.gate();
	let outcome: "succeeds" | "fails" = "succeeds";
	const claimingHolds = fixture.gate();
	const paused = fixture.instance({ pause, probe });
	await started(
		fixture,
		paused,
		holding("paused", runs, pausedHolds, () => outcome === "fails"),
	);
	await paused.emit(fixture.topic, 1);
	await fixture.until(
		"the paused holder runs the delivery",
		() => runs.items.length === 1,
	);
	const claiming = fixture.instance();
	await started(
		fixture,
		claiming,
		holding("claiming", runs, claimingHolds, () => false),
	);

	await fixture.until(
		"another instance claims the delivery once its lease ends",
		() => runs.items.length === 2,
		{ afterMs: MIN_LEASE_MS },
	);
	pause.resume();
	await fixture.until(
		"the paused holder's extensions are answered",
		() => pause.extensions.items.length > 0,
	);

	return {
		pause,
		probe,
		runs,
		finish: (finished) => {
			outcome = finished;
			pausedHolds.open();
		},
	};
}

export const fenceCases = {
	"fences a holder paused past its lease, which then hands nothing back":
		async (fixture: ContractFixture) => {
			const holder = await pausedWhileAnotherInstanceClaims(fixture);

			holder.finish("fails");
			await fixture.until(
				"the paused holder's hand-back is answered",
				() => holder.pause.handBacks.items.length === 1,
			);

			assertClaim({
				claim: "the claiming instance runs the delivery as attempt 2",
				actual: holder.runs.items,
				expected: [
					{ holder: "paused", deliveryCount: 1 },
					{ holder: "claiming", deliveryCount: 2 },
				],
			});
			assertClaim({
				claim:
					"every extension the paused holder makes once it resumes finds the delivery fenced",
				actual: [...new Set(holder.pause.extensions.items)],
				expected: ["fenced"],
			});
			assertClaim({
				claim: "the paused holder's hand-back finds the delivery fenced",
				actual: holder.pause.handBacks.items,
				expected: ["fenced"],
			});
		},

	"acknowledges what a holder paused past its lease finished": async (
		fixture: ContractFixture,
	) => {
		const holder = await pausedWhileAnotherInstanceClaims(fixture);

		holder.finish("succeeds");
		await fixture.poll(
			"the paused holder's acknowledgement is answered",
			() =>
				holder.probe.processedCalls.length +
					holder.probe.ackFailedCalls.length >
				0,
		);

		assertClaim({
			claim: "the paused holder's acknowledgement goes through",
			actual: {
				processed: holder.probe.processedCalls.length,
				ackFailures: holder.probe.ackFailedCalls.map(({ error }) => error),
			},
			expected: { processed: 1, ackFailures: [] },
		});
	},
};
