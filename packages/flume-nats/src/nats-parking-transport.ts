import { Socket } from "node:net";
import {
	Envelope,
	InvalidFlumeConfigurationError,
	isReplayId,
	MAX_PARKING_FRAME_BYTES,
	PublishAdmissionError,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import {
	ParkingEntry,
	ParkingTransport,
	parkingPageSize,
	ReplayAttempt,
	ReplayOutcome,
} from "@joaofnds/flume/operator";
import { headers } from "@nats-io/nats-core";
import { NodeConnectionOptions } from "@nats-io/transport-node";
import {
	addressFor,
	natsReplayAddress,
	replayHeader,
	TopicAddress,
} from "./nats-address";
import { startDial } from "./nats-dial";
import { natsFailureReason } from "./nats-failure-reason";
import {
	NatsParkingDecisions,
	ParkingPosition,
	parkingFenceHeader,
} from "./nats-parking-decisions";
import { isRejected } from "./nats-publish-rejection";
import { NatsSession } from "./nats-session";
import { NatsTopology } from "./nats-topology";
import { requireMatch } from "./nats-topology-profile";
import { NoopBrokerProbe } from "./noop-broker-probe";
import { resolveOptions } from "./options";

function sequence(value: string) {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 1 || String(number) !== value)
		throw new InvalidFlumeConfigurationError(
			"parking.position",
			"a positive decimal JetStream sequence",
		);
	return number;
}

/** Dedicated operator connection. Each accepted send carries its own physical retirement fence. */
export class NatsParkingTransport implements ParkingTransport, AsyncDisposable {
	private active = 0;
	private constructor(
		private readonly topology: NatsTopology,
		private readonly session: NatsSession,
		private readonly timeout: number,
	) {}

	static async connect(topology: NatsTopology, nats: NodeConnectionOptions) {
		const options = resolveOptions({
			topology,
			nats: { ...nats, reconnect: false },
		});
		const life = new AbortController();
		const dial = startDial(
			options.nats,
			life.signal,
			options.settlement.timeoutMs,
		);
		let session: NatsSession;
		try {
			session = await NatsSession.open(
				await dial.result,
				options,
				new NoopBrokerProbe(),
				life.signal,
			);
		} catch (cause) {
			await dial.retired;
			throw cause;
		}
		void session.nc.closed().then(() => session.requests.retireClosedSockets());
		return new NatsParkingTransport(
			topology,
			session,
			options.settlement.timeoutMs,
		);
	}

	private member(parking: Topic) {
		const member = this.topology.manifest
			.partition(parking)
			.subscriptions.find((s) => s.parking.equals(parking));
		requireMatch(member !== undefined, "replay.member");
		return member;
	}
	private async bounded<T>(operation: () => Promise<T>) {
		if (this.active >= 8) throw new PublishAdmissionError("capacity");
		this.active++;
		try {
			return await operation();
		} finally {
			this.active--;
		}
	}

	read(parking: Topic, position: string) {
		return this.bounded(async () => {
			this.member(parking);
			const seq = sequence(position);
			const info = await this.topology.inspectStream(this.session.jsm, parking);
			const entry = await this.entry(parking, info.config.name, seq);
			await this.topology.inspectStream(this.session.jsm, parking);
			return entry;
		});
	}

	page(parking: Topic, after?: string, limit?: number) {
		return this.bounded(async () => {
			this.member(parking);
			const count = parkingPageSize(limit);
			const cursor = after === undefined ? 0 : sequence(after);
			const info = await this.topology.inspectStream(this.session.jsm, parking);
			const first = Math.max(info.state.first_seq, cursor + 1, 1);
			const last = Math.min(info.state.last_seq, first + count - 1);
			const entries: ParkingEntry[] = [];
			const deadline = performance.now() + this.timeout;
			for (let seq = first; seq <= last; seq++) {
				if (performance.now() >= deadline)
					throw new PublishAdmissionError("deadline");
				const entry = await this.entry(parking, info.config.name, seq);
				if (entry) entries.push(entry);
			}
			await this.topology.inspectStream(this.session.jsm, parking);
			return {
				entries,
				next: last < info.state.last_seq ? String(last) : undefined,
			};
		});
	}

	private async entry(
		parking: Topic,
		stream: string,
		seq: number,
	): Promise<ParkingEntry | undefined> {
		const msg = await this.session.jsm.streams.getMessage(stream, { seq });
		if (!msg) return undefined;
		requireMatch(
			msg.seq === seq &&
				msg.subject ===
					addressFor(parking, this.topology.manifest.generation).subject,
			"parking.source",
		);
		const position = String(seq);
		try {
			const frame = msg.data;
			if (frame.length === 0 && msg.header?.has(parkingFenceHeader))
				return undefined;
			if (frame.length <= MAX_PARKING_FRAME_BYTES) return { position, frame };
		} catch {
			// Preserve the source position even if its native payload cannot be read.
		}
		return { position };
	}

	parkingIncident(parking: Topic) {
		return this.bounded(() =>
			new NatsParkingDecisions(
				this.topology,
				this.member(parking),
				() => this.session,
			).incident(),
		);
	}
	parkingDecision(parking: Topic, source: ParkingPosition) {
		return this.bounded(() =>
			new NatsParkingDecisions(
				this.topology,
				this.member(parking),
				() => this.session,
			).inspect(source),
		);
	}

	authorizeParkingTrial(parking: Topic, source: ParkingPosition) {
		return this.bounded(() =>
			new NatsParkingDecisions(
				this.topology,
				this.member(parking),
				() => this.session,
			).authorizeTrial(source),
		);
	}

	send(parking: Topic, attempt: ReplayAttempt): Promise<void> {
		return this.bounded(async () => {
			const member = this.member(parking);
			requireMatch(attempt.destination === parking.key(), "replay.destination");
			const id = attempt.id;

			const socket = this.session.requests.connectedSocket();
			const bytes = this.snapshot(member.topic, attempt);
			await this.topology.inspectConsumer(this.session.jsm, member, "replay");
			const address = natsReplayAddress(
				member,
				this.topology.manifest.generation,
			);
			await this.publish(attempt, address, bytes, socket, id);
		});
	}

	sendLive(topic: Topic, attempt: ReplayAttempt): Promise<void> {
		return this.bounded(async () => {
			requireMatch(
				topic.parking === undefined && topic.key() === attempt.destination,
				"outbox.destination",
			);
			const socket = this.session.requests.connectedSocket();
			const bytes = this.snapshot(topic, attempt);
			await this.topology.inspectStream(this.session.jsm, topic);
			await this.publish(
				attempt,
				addressFor(topic, this.topology.manifest.generation),
				bytes,
				socket,
			);
		});
	}

	private snapshot(topic: Topic, attempt: ReplayAttempt) {
		requireMatch(isReplayId(attempt.id), "publish.intent");
		const { body } = attempt;
		validateTopicFrame(topic, body);
		const snapshot = Uint8Array.from(body);
		requireMatch(
			Envelope.parse(snapshot).id.key() === attempt.eventId,
			"publish.eventId",
		);
		return snapshot;
	}

	private async publish(
		attempt: ReplayAttempt,
		address: TopicAddress,
		bytes: Uint8Array,
		socket: Socket,
		replayId?: string,
	) {
		const remaining = Math.min(this.timeout, attempt.deadline - Date.now());
		if (!Number.isFinite(remaining) || remaining < 1)
			throw new PublishAdmissionError("deadline");
		const deadline = performance.now() + remaining;
		const metadata = headers();
		if (replayId) metadata.set(replayHeader, replayId);
		let open = true;
		let retirement: Promise<void> | undefined;
		try {
			await attempt.submit(() => {
				if (!open || retirement) throw new PublishAdmissionError("reservation");
				const retired = Promise.withResolvers<void>();
				retirement = retired.promise;
				let issued = false;
				const outcome = this.session.requests
					.run(async () => {
						requireMatch(
							this.session.requests.connectedSocket() === socket,
							"publish.connection",
						);
						const timeout = Math.floor(deadline - performance.now());
						if (timeout < 1) throw new PublishAdmissionError("deadline");
						issued = true;
						const ack = await this.session.js.publish(address.subject, bytes, {
							timeout,
							retries: 1,
							headers: metadata,
							expect: { streamName: address.stream.name },
						});
						return performance.now() < deadline &&
							ack.stream === address.stream.name &&
							!ack.duplicate &&
							Number.isSafeInteger(ack.seq) &&
							ack.seq > 0
							? ("confirmed" as const)
							: ("unknown" as const);
					}, retired.resolve)
					.catch((cause): ReplayOutcome => {
						if (!issued) return "refused";
						return isRejected(cause) ||
							natsFailureReason(cause, "failed") === "refused"
							? "rejected"
							: "unknown";
					});
				return { outcome, retired: retirement };
			});
		} finally {
			open = false;
			await retirement;
		}
	}

	close() {
		return this.session.close();
	}
	[Symbol.asyncDispose]() {
		return this.close();
	}
}
