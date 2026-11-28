import { InvalidDeadLetterError } from "../domain/invalid-dead-letter-error";
import type { Topic } from "../domain/topic";
import { type ParkedEvent, readParkedEvent } from "./parked-event";
import { type ParkingTransport, parkingPageSize } from "./parking-transport";
import type { ReplayIntentStore } from "./replay-intent-store";

export type ParkedRecord =
	| { readonly status: "ready"; readonly event: ParkedEvent }
	| { readonly status: "quarantined" | "invalid"; readonly position: string };

export class ParkingOperator {
	constructor(
		private readonly transport: ParkingTransport,
		private readonly intents: ReplayIntentStore,
	) {}

	newRequestId(): string {
		return this.intents.newRequestId();
	}

	async list(parking: Topic, after?: string, limit?: number) {
		const size = parkingPageSize(limit);
		const page = await this.transport.page(parking, after, size);
		if (page.entries.length > size)
			throw new InvalidDeadLetterError("parking page limit");
		const entries = page.entries.map((entry): ParkedRecord => {
			try {
				const parsed = readParkedEvent(parking, entry);
				return parsed
					? { status: "ready", event: parsed.event }
					: { status: "quarantined", position: entry.position };
			} catch {
				return { status: "invalid", position: entry.position };
			}
		});
		return { entries, next: page.next };
	}

	async accept(parking: Topic, event: ParkedEvent, requestId: string) {
		const { position, destination, episode, eventId, bodyHash } = event;
		if (!parking.parking || parking.key() !== destination)
			throw new InvalidDeadLetterError("destination");
		const request = { requestId, destination, episode, eventId, bodyHash };
		const accepted = this.intents.resume(request);
		if (accepted) return accepted;

		const entry = await this.transport.read(parking, position);
		if (!entry || entry.position !== position)
			throw new InvalidDeadLetterError("parking position");
		const source = readParkedEvent(parking, entry);
		if (
			!source ||
			source.event.episode !== episode ||
			source.event.eventId !== eventId ||
			source.event.bodyHash !== bodyHash
		)
			throw new InvalidDeadLetterError("parking evidence");
		return this.intents.acceptParkingRequest(request, source.body);
	}

	async relay(parking: Topic, intentId: string) {
		const intent = this.intents.get(intentId);
		if (!parking.parking || !intent || intent.destination !== parking.key())
			throw new InvalidDeadLetterError("replay destination");
		return this.intents.relay(
			(attempt) => this.transport.send(parking, attempt),
			intentId,
		);
	}
}
