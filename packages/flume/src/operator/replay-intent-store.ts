import { type DatabaseSync } from "node:sqlite";
import { Envelope } from "../application/envelope";
import {
	MAX_LIVE_FRAME_BYTES,
	validateFrameSize,
} from "../domain/frame-limits";
import { boundedSetting } from "../domain/option-bag";
import { isReplayId } from "../domain/replay-id";
import { PublishOutcomeError } from "../ports/publish-outcome-error";
import { systemRecoveryTime } from "../ports/recovery/recovery-time";
import { RetryDelayPolicy } from "../ports/recovery/retry-delay-policy";
import { ReplayDatabase, type ReservedIntent } from "./replay-database";
import {
	type ReplayAttempt,
	type ReplayIntent,
	type ReplayNativeSend,
	type ReplayRequest,
	replayBodyHash,
	replayIntentId,
} from "./replay-intent";
import { type ReplayOptions } from "./replay-policy";

export interface ReplayClock {
	/** Unix epoch milliseconds, preserved across process restart. */
	now(): number;
	random(): number;
	after?(milliseconds: number, elapsed: () => void): () => void;
	monotonicNow?(): number;
}

interface RelayOwner {
	readonly lock: DatabaseSync;
	readonly retirement: PromiseWithResolvers<void>;
	readonly active: Set<string>;
}

// Hold authority even if a caller drops its relay promise during an unretired native send.
const owners = new Set<RelayOwner>();

function checkedNow(clock: ReplayClock): number {
	const now = clock.now();
	if (
		!Number.isSafeInteger(now) ||
		now < 0 ||
		now > Number.MAX_SAFE_INTEGER - 86400000
	)
		throw new Error("invalid relay clock");
	return now;
}

function requestBinding(request: ReplayRequest): ReplayRequest {
	return {
		episode: request.episode,
		destination: request.destination,
		requestId: request.requestId,
		eventId: request.eventId,
		bodyHash: request.bodyHash,
	};
}

export class ReplayIntentStore {
	private owner?: RelayOwner;
	private readonly delay: RetryDelayPolicy;

	private constructor(
		private readonly storage: ReplayDatabase,
		private readonly clock: ReplayClock,
	) {
		this.delay = new RetryDelayPolicy(
			storage.policy.retryDelay,
			{},
			clock,
			"relay.retryDelay",
		);
	}

	static open(
		directory: string,
		options?: ReplayOptions,
		clock: ReplayClock = { now: Date.now, random: Math.random },
	) {
		return new ReplayIntentStore(
			ReplayDatabase.open(directory, options),
			clock,
		);
	}
	get statePath() {
		return this.storage.statePath;
	}
	get policy() {
		return this.storage.policy;
	}

	/** Admission retry needs only the caller's immutable binding after source expiry. */
	resume(request: ReplayRequest): ReplayIntent | undefined {
		const binding = requestBinding(request);
		return this.storage.resume(
			replayIntentId(binding),
			binding,
			checkedNow(this.clock),
		);
	}
	/** Generate and persist this ID at the caller before an operator asks for replay. */
	newRequestId(): string {
		return this.storage.newRequestId(checkedNow(this.clock));
	}

	acceptParkingRequest(request: ReplayRequest, body: Uint8Array): ReplayIntent {
		const parts =
			/^(\d{1,16}):(\d{1,16}):[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.exec(
				request.requestId,
			);
		if (
			!parts ||
			!Number.isSafeInteger(Number(parts[1])) ||
			!Number.isSafeInteger(Number(parts[2]))
		)
			throw new Error("supply an operator-issued replay request ID");
		return this.capture(request, body, undefined, {
			at: Number(parts[1]),
			generation: Number(parts[2]),
		});
	}

	/** Accept independently authorized source evidence. Optional business writes share this commit. */
	accept(
		request: ReplayRequest,
		body: Uint8Array,
		business?: (db: DatabaseSync) => void,
	): ReplayIntent {
		return this.capture(request, body, business);
	}

	private capture(
		request: ReplayRequest,
		body: Uint8Array,
		business?: (db: DatabaseSync) => void,
		issuance?: { readonly at: number; readonly generation: number },
	): ReplayIntent {
		const binding = requestBinding(request);
		const id = replayIntentId(binding);
		validateFrameSize(body, MAX_LIVE_FRAME_BYTES);
		const copy = Uint8Array.from(body);
		if (
			replayBodyHash(copy) !== binding.bodyHash ||
			Envelope.parse(copy).id.key() !== binding.eventId
		)
			throw new Error("conflicting replay envelope");
		return this.storage.accept(
			id,
			binding,
			copy,
			checkedNow(this.clock),
			business,
			issuance,
		);
	}
	get(id: string) {
		if (!isReplayId(id)) return undefined;
		return this.storage.get(id, checkedNow(this.clock));
	}
	page(after = "", limit = 64): ReplayIntent[] {
		if (after !== "" && !isReplayId(after))
			throw new Error("invalid replay page cursor");
		return this.storage.page(
			after,
			boundedSetting(limit, "relay.page", 64, 1, 256, "records"),
			checkedNow(this.clock),
		);
	}
	prune(limit = 64): number {
		return this.storage.prune(
			checkedNow(this.clock),
			boundedSetting(limit, "relay.prune", 64, 1, 256, "receipts"),
		);
	}
	discard(id: string): boolean {
		if (!isReplayId(id)) return false;
		return this.storage.discard(id, checkedNow(this.clock));
	}

	/** Spend at most the currently free native slots. A competing process returns zero. */
	async relay(
		send: (attempt: ReplayAttempt) => Promise<void>,
		intentId?: string,
	): Promise<number> {
		if (intentId !== undefined && !isReplayId(intentId)) return 0;
		let owner = this.owner;
		if (!owner) {
			const lock = this.storage.lock();
			if (!lock) return 0;
			owner = {
				lock,
				retirement: Promise.withResolvers<void>(),
				active: new Set(),
			};
			this.owner = owner;
			owners.add(owner);
		}
		try {
			const available = this.policy.activeSends - owner.active.size;
			if (!available) return 0;
			const work = this.storage.reserve(
				checkedNow(this.clock),
				available,
				[...owner.active],
				intentId,
				(attempt) => this.delay.delay("relay", attempt),
			);
			for (const reserved of work) owner.active.add(reserved.intent.id);
			const results = await Promise.allSettled(
				work.map((reserved) => this.run(owner, reserved, send)),
			);
			for (const result of results)
				if (result.status === "rejected") throw result.reason;
			return work.length;
		} finally {
			this.releaseIdle(owner);
		}
	}

	/** Wait for this relay owner's outstanding sender callbacks and native requests to retire. */
	waitForRetirement(): Promise<void> {
		return this.owner?.retirement.promise ?? Promise.resolve();
	}

	private releaseIdle(owner: RelayOwner) {
		if (this.owner !== owner || owner.active.size) return;
		owner.lock.close();
		owners.delete(owner);
		this.owner = undefined;
		owner.retirement.resolve();
	}

	private async run(
		owner: RelayOwner,
		reserved: ReservedIntent,
		send: (attempt: ReplayAttempt) => Promise<void>,
	) {
		const { intent, reservedAt } = reserved;
		const deadline = Math.min(
			intent.deadline,
			reservedAt + this.policy.attemptDeadlineMs,
		);
		const monotonicDeadline =
			(this.clock.monotonicNow?.() ?? performance.now()) +
			Math.max(0, deadline - reservedAt);
		let submitted: Promise<void> | undefined;
		let open = true;
		const expiry = Promise.withResolvers<void>();
		const elapsed = () => {
			const beforeSubmit = open;
			open = false;
			try {
				this.storage.finish(
					reserved,
					beforeSubmit ? "refused" : "unknown",
					checkedNow(this.clock),
				);
				expiry.resolve();
			} catch (error) {
				expiry.reject(error);
			}
		};
		const wait = Math.max(
			0,
			Math.ceil(
				Math.min(
					deadline - checkedNow(this.clock),
					monotonicDeadline -
						(this.clock.monotonicNow?.() ?? performance.now()),
				),
			),
		);
		const cancel = this.clock.after
			? this.clock.after(wait, elapsed)
			: systemRecoveryTime.after(wait, elapsed);
		const submit = (native: () => ReplayNativeSend) => {
			if (!open) throw new Error("closed relay reservation");
			open = false;
			submitted = this.publish(
				reserved,
				deadline,
				monotonicDeadline,
				native,
				expiry.promise,
			);
			return submitted;
		};
		const sender = async () => {
			try {
				await send({
					id: intent.id,
					destination: intent.destination,
					eventId: intent.eventId,
					body: reserved.body,
					deadline,
					submit,
				});
			} finally {
				open = false;
				if (submitted) await submitted;
				else this.storage.finish(reserved, "refused", checkedNow(this.clock));
			}
		};
		const retired = sender().finally(() => {
			cancel();
			owner.active.delete(intent.id);
			this.releaseIdle(owner);
		});
		await Promise.race([retired, expiry.promise]);
	}

	private async publish(
		reserved: ReservedIntent,
		deadline: number,
		monotonicDeadline: number,
		native: () => ReplayNativeSend,
		expiry: Promise<void>,
	): Promise<void> {
		const remaining = () => {
			const now = checkedNow(this.clock);
			return now < reserved.reservedAt
				? 0
				: Math.min(
						deadline - now,
						monotonicDeadline -
							(this.clock.monotonicNow?.() ?? performance.now()),
					);
		};
		if (remaining() <= 0) {
			this.storage.finish(reserved, "refused", checkedNow(this.clock));
			return;
		}
		this.storage.handoff(reserved);
		if (remaining() <= 0) {
			this.storage.finish(reserved, "refused", checkedNow(this.clock));
			return;
		}
		let physical: ReplayNativeSend;
		try {
			physical = native();
		} catch (error) {
			this.storage.finish(
				reserved,
				error instanceof PublishOutcomeError ? error.outcome : "unknown",
				checkedNow(this.clock),
			);
			return;
		}
		const retired = physical.retired.then(
			() => {},
			() => {},
		);
		try {
			const outcome = await Promise.race([
				physical.outcome.catch((error: unknown) =>
					error instanceof PublishOutcomeError
						? error.outcome
						: ("unknown" as const),
				),
				expiry.then(() => "unknown" as const),
			]);
			this.storage.finish(reserved, outcome, checkedNow(this.clock));
		} finally {
			await retired;
		}
	}
}
