import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Envelope } from "../application/envelope";
import { DeadLetter } from "../domain/dead-letter";
import { DeliveryMode } from "../domain/delivery-mode";
import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { ParkingOperator } from "./parking-operator";
import type { ParkingEntry, ParkingTransport } from "./parking-transport";
import { ReplayIntentStore } from "./replay-intent-store";

it("accepts only the parked member's verified envelope and can recover the receipt after source expiry", async () => {
	const dir = mkdtempSync(join(tmpdir(), "flume-parking-operator-"));
	try {
		const address = (instanceId: string) =>
			new Topic("orders", {
				delivery: DeliveryMode.Broadcast,
				subscription: "ship",
				instanceId,
			});
		const parking = address("east"),
			sibling = address("west");
		const id = new EventId({ producer: "orders", value: "17" });
		const bytes = new Envelope({
			id,
			dispatchedAt: new Date(42),
			payload: Uint8Array.of(1, 2),
		}).toBytes();
		function parked(destination: Topic, eventId: string, replayId?: string) {
			return new DeadLetter({
				body: bytes,
				details: {
					source: { cause: "attempts-exhausted", eventId },
					destination: destination.key(),
					parkedAt: new Date(4),
					deliveryCount: 6,
					handlerInvoked: false,
					replayId,
				},
			}).toBytes();
		}
		const rows: ParkingEntry[] = [
			{ position: "1", frame: parked(sibling, id.key()) },
			{ position: "2", frame: parked(parking, "forged") },
			{ position: "3" },
			{ position: "4", frame: parked(parking, id.key()) },
			{ position: "5", frame: parked(parking, id.key(), "a".repeat(64)) },
		];
		const sends: string[] = [];
		const transport: ParkingTransport = {
			async page() {
				return { entries: rows };
			},
			async read(_member, position) {
				return rows.find((row) => row.position === position);
			},
			async send(member, attempt) {
				await attempt.submit(() => {
					sends.push(member.key());
					expect(attempt.body).toEqual(bytes);
					return {
						outcome: Promise.resolve("confirmed"),
						retired: Promise.resolve(),
					};
				});
			},
		};
		let now = 1000;
		const store = ReplayIntentStore.open(
			dir,
			{ receiptHorizonMs: 50 },
			{ now: () => now, random: () => 0.5 },
		);
		const operator = new ParkingOperator(transport, store);
		const requestId = operator.newRequestId();
		const { entries } = await operator.list(parking);
		expect(entries.map((row) => row.status)).toEqual([
			"invalid",
			"invalid",
			"invalid",
			"ready",
			"ready",
		]);
		const first = entries[3],
			replay = entries[4];
		if (first.status !== "ready" || replay.status !== "ready")
			throw new Error("expected two replayable entries");
		expect(first.event.episode).not.toBe(replay.event.episode);
		await expect(
			operator.accept(sibling, first.event, requestId),
		).rejects.toThrow("destination");
		await expect(
			operator.accept(parking, { ...first.event, position: "2" }, requestId),
		).rejects.toThrow("identity");
		const originalRow = rows.find(
			(row) => row.position === first.event.position,
		);
		if (!originalRow) throw new Error("missing parked source fixture");
		const accepted = await operator.accept(parking, first.event, requestId);
		rows.length = 0;
		expect((await operator.accept(parking, first.event, requestId)).id).toBe(
			accepted.id,
		);
		await expect(operator.relay(sibling, accepted.id)).rejects.toThrow(
			"destination",
		);
		await operator.relay(parking, accepted.id);
		await operator.relay(parking, accepted.id);
		expect(sends).toEqual([parking.key()]);
		expect(store.get(accepted.id)?.state).toBe("confirmed");
		rows.push(originalRow);
		now += 51;
		await expect(
			operator.accept(parking, first.event, requestId),
		).rejects.toThrow("expired");
		expect(store.prune()).toBe(1);
		await expect(
			operator.accept(parking, first.event, requestId),
		).rejects.toThrow("expired");
		now -= 40;
		await expect(
			operator.accept(parking, first.event, requestId),
		).rejects.toThrow("expired");
		now += 42;
		const second = await operator.accept(
			parking,
			first.event,
			operator.newRequestId(),
		);
		expect(second.id).not.toBe(accepted.id);
		expect(sends).toHaveLength(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
