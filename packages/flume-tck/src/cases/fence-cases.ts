import { EventHandler, Flume, PermanentFailure } from "@joaofnds/flume";
import { FakeProbe, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";
import { HolderPause } from "../holder-pause";
import { listed } from "../listed";

const LONG_LEASE_MS = 60_000;

type Outcome = "succeeds" | "fails" | "parks";

interface Run {
	readonly holder: "paused" | "claiming";
	readonly deliveryCount: number;
}

interface PausedHolder {
	readonly pause: HolderPause;
	readonly probe: FakeProbe;
	readonly claimingProbe: FakeProbe;
	readonly claiming: Flume;
	readonly runs: Collector<Run>;
	finish(outcome: Outcome): void;
	finishClaiming(outcome: Outcome): void;
}

class GatedHolder {
	private outcome: Outcome = "succeeds";

	constructor(
		private readonly holder: Run["holder"],
		private readonly runs: Collector<Run>,
		private readonly released: Gate,
	) {}

	readonly handler: EventHandler = {
		handle: async (event) => {
			this.runs.add({
				holder: this.holder,
				deliveryCount: event.deliveryCount,
			});
			await this.released.passed;
			if (this.outcome === "fails") throw new Error("charge declined");

			if (this.outcome === "parks")
				throw new PermanentFailure("the order cannot be charged");
		},
	};

	finish(outcome: Outcome): void {
		this.outcome = outcome;
		this.released.open();
	}
}

function registered(
	fixture: ContractFixture,
	app: Flume,
	{
		handler,
		leaseMs,
	}: { readonly handler: EventHandler; readonly leaseMs: number },
): void {
	app.topic(fixture.topic);
	app.on(fixture.topic, "charge", handler, { leaseMs, slots: 1 });
}

async function started(
	fixture: ContractFixture,
	app: Flume,
	handler: EventHandler,
): Promise<void> {
	registered(fixture, app, { handler, leaseMs: MIN_LEASE_MS });
	await app.start();
}

async function pausedWhileAnotherInstanceClaims(
	fixture: ContractFixture,
): Promise<PausedHolder> {
	const pause = fixture.pause();
	const probe = new FakeProbe();
	const runs = fixture.collector<Run>();
	const pausedHeld = new GatedHolder("paused", runs, fixture.gate());
	const claimingHeld = new GatedHolder("claiming", runs, fixture.gate());
	const paused = fixture.instance({ pause, probe });

	await started(fixture, paused, pausedHeld.handler);
	await paused.emit(fixture.topic, 1, { id: "order-1" });
	await fixture.until(
		"the paused holder runs the delivery",
		() => runs.items.length === 1,
	);
	const claimingProbe = new FakeProbe();
	const claiming = fixture.instance({ probe: claimingProbe });

	await started(fixture, claiming, claimingHeld.handler);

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
		claimingProbe,
		claiming,
		runs,
		finish: (outcome) => pausedHeld.finish(outcome),
		finishClaiming: (outcome) => claimingHeld.finish(outcome),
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

	"hands a paused holder's delivery over once the lease a reconcile shortened ends":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			registered(fixture, earlier, {
				handler: fixture.handler(),
				leaseMs: LONG_LEASE_MS,
			});
			await earlier.declare();
			const reconciling = fixture.instance();
			registered(fixture, reconciling, {
				handler: fixture.handler(),
				leaseMs: MIN_LEASE_MS,
			});
			await reconciling.declare({ reconcile: true });

			const holder = await pausedWhileAnotherInstanceClaims(fixture);

			assertClaim({
				claim:
					"the claiming instance runs the delivery as attempt 2 once the reconciled lease has passed",
				actual: holder.runs.items,
				expected: [
					{ holder: "paused", deliveryCount: 1 },
					{ holder: "claiming", deliveryCount: 2 },
				],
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
				holder.probe.handledCalls.length + holder.probe.ackFailedCalls.length >
				0,
		);
		await fixture.nothingPending("charge");

		assertClaim({
			claim: "the paused holder's acknowledgement goes through",
			actual: {
				handled: holder.probe.handledCalls.length,
				ackFailures: holder.probe.ackFailedCalls.map(({ error }) => error),
			},
			expected: { handled: 1, ackFailures: [] },
		});
	},

	"parks once a delivery that a holder paused past its lease and the instance that claimed it both park":
		async (fixture: ContractFixture) => {
			const holder = await pausedWhileAnotherInstanceClaims(fixture);

			holder.finish("parks");
			holder.finishClaiming("parks");
			await fixture.until(
				"the paused holder's park is answered",
				() => holder.pause.parks.items.length === 1,
			);
			await fixture.poll(
				"the claiming instance parks the delivery",
				() => holder.claimingProbe.parkedCalls.length > 0,
			);
			const parked = await holder.claiming.parked(fixture.topic, "charge", {
				limit: 100,
			});

			assertClaim({
				claim:
					"the paused holder's park finds the delivery fenced, and the subscription holds the claiming instance's dead letter alone",
				actual: {
					pausedPark: holder.pause.parks.items,
					parked: parked.map(listed),
				},
				expected: {
					pausedPark: ["fenced"],
					parked: [["order-1", "permanent-failure", 2]],
				},
			});
		},
};
