import {
	ConsumerBindingError,
	ConsumerFailureReason,
	ConsumerLifetime,
	InvalidFlumeConfigurationError,
	ManagedReplacement,
	ManagedReplacementOptions,
	ReplacementError,
} from "@joaofnds/flume";
import { ConnectionError } from "@nats-io/nats-core";
import { BrokerProbe } from "./broker-probe";
import { DeliveryGapWatcher } from "./delivery-gap-watcher";
import { joinCleanup } from "./join-cleanup";
import { NatsConsumer } from "./nats-consumer";
import { closeConnection, startDial } from "./nats-dial";
import { natsFailureReason, retryableInspection } from "./nats-failure-reason";
import { NatsSession } from "./nats-session";
import { ResolvedNatsOptions } from "./options";
import { RebindingConsumer } from "./rebinding-consumer";

type Rebind = (
	session: NatsSession,
	signal: AbortSignal,
) => Promise<NatsConsumer>;
interface Candidate {
	readonly session: NatsSession;
	readonly retired: () => void;
	readonly bound: Map<RebindingConsumer, NatsConsumer>;
	readonly failed: Map<
		RebindingConsumer,
		{ reason: ConsumerFailureReason; cause: unknown }
	>;
}

export class NatsReplacement {
	private readonly gate: ManagedReplacement;
	private readonly attempts = new Set<Promise<void>>();
	private readonly subscribers = new Map<RebindingConsumer, Rebind>();

	constructor(
		policy: ManagedReplacementOptions,
		private readonly options: ResolvedNatsOptions,
		private readonly probe: BrokerProbe,
	) {
		this.gate = new ManagedReplacement(
			{
				optionPath: "nats.managedReplacement",
				startsPerMinute: 5,
				concurrency: 1,
				owners: 1,
			},
			policy,
		);
	}

	register(
		initial: NatsConsumer,
		bind: Rebind,
		gaps?: DeliveryGapWatcher,
	): RebindingConsumer {
		const handle = new RebindingConsumer(initial, gaps);
		this.subscribers.set(handle, bind);
		handle.lifetime.observeTerminal(() => this.subscribers.delete(handle));
		return handle;
	}

	connectionOwners(): ConsumerLifetime[] {
		return Array.from(this.subscribers.keys(), (handle) => handle.owner);
	}

	async recover(episode: {
		readonly cause: unknown;
		readonly reason: ConsumerFailureReason;
		readonly owner: ConsumerLifetime;
		readonly signal: AbortSignal;
		readonly permission: AbortSignal;
		readonly install: (session: NatsSession) => void;
		readonly predecessor: Promise<void>;
	}): Promise<void> {
		const { cause, owner, install, predecessor } = episode;
		const signal = AbortSignal.any([episode.signal, episode.permission]);
		owner.stall();
		try {
			await this.gate.recover(
				"broker",
				signal,
				{
					predecessor: joinCleanup([
						predecessor,
						...[...this.subscribers.keys()].map((handle) => handle.suspend()),
					]),
					start: (attempt, ms) => {
						const completion = Promise.withResolvers<void>();
						this.attempts.add(completion.promise);
						const retired = () => {
							this.attempts.delete(completion.promise);
							completion.resolve();
						};
						return this.start(attempt, ms, retired).catch((cause) => {
							if (!(
								cause instanceof ReplacementError &&
								cause.reason === "retirement-failed"
							))
								retired();
							throw cause;
						});
					},
					install: (candidate) => {
						if (candidate.session.nc.isClosed())
							throw new ConnectionError(
								"replacement connection ended before installation",
							);

						install(candidate.session);
						for (const [handle, next] of candidate.bound) handle.install(next);
						for (const [handle, failure] of candidate.failed)
							handle.finish({
								status: "terminal",
								scope: "subscription",
								...failure,
							});
						candidate.retired();
					},
					discard: (candidate) =>
						joinCleanup(
							[...candidate.bound.values()].map((handle) => handle.stop()),
							async () => {
								await candidate.session.close();
								candidate.retired();
							},
						),
					retryable: (error) =>
						error instanceof ReplacementError
							? error.reason === "attempt-timeout"
							: retryableInspection(error),
				},
				cause,
			);
		} catch (error) {
			if (episode.signal.aborted) return;
			if (episode.permission.aborted) {
				RebindingConsumer.failConnection(
					this.subscribers.keys(),
					owner,
					episode.reason,
					cause,
					cause,
				);
				return;
			}

			const reason =
				error instanceof ConsumerBindingError
					? error.reason
					: natsFailureReason(
							error,
							error instanceof ReplacementError ? "exhausted" : "failed",
						);
			RebindingConsumer.failConnection(
				this.subscribers.keys(),
				owner,
				reason,
				error,
				cause,
			);
		}
	}

	async stop(): Promise<void> {
		await joinCleanup(
			[...this.subscribers.keys()].map((handle) => handle.stop()),
			() => joinCleanup(this.attempts),
		);
	}

	private async start(
		signal: AbortSignal,
		budgetMs: number,
		retired: () => void,
	): Promise<Candidate> {
		const dial = startDial(this.options.nats, signal, budgetMs);
		const nc = await dial.result.catch(async (cause) => {
			await dial.retired;
			throw cause;
		});
		let session: NatsSession | undefined;
		const bound = new Map<RebindingConsumer, NatsConsumer>();
		const failed: Candidate["failed"] = new Map();
		try {
			session = await NatsSession.open(nc, this.options, this.probe, signal);
			for (const [handle, bind] of this.subscribers) {
				signal.throwIfAborted();
				try {
					bound.set(
						handle,
						await bind(session, AbortSignal.any([signal, handle.revoked])),
					);
				} catch (cause) {
					if (!handle.live) continue;

					const reason =
						cause instanceof ConsumerBindingError
							? cause.reason
							: cause instanceof InvalidFlumeConfigurationError
								? "refused"
								: natsFailureReason(cause, "failed");
					if (reason === "failed") throw cause;

					failed.set(handle, { reason, cause });
				}
			}
			signal.throwIfAborted();
			return { session, bound, failed, retired };
		} catch (cause) {
			try {
				await joinCleanup(
					[...bound.values()].map((handle) => handle.stop()),
					() => (session ? session.close() : closeConnection(nc)),
				);
			} catch (cleanup) {
				throw new ReplacementError("retirement-failed", {
					cause: new AggregateError(
						[cause, cleanup],
						"NATS candidate could not be retired",
					),
				});
			}
			throw cause;
		}
	}
}
