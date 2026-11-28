import { DatabaseSync } from "node:sqlite";
import { Envelope, EventId, JsonCodec, Topic } from "@joaofnds/flume";
import {
	type ReplayAttempt,
	type ReplayClock,
	ReplayIntentStore,
	type ReplayOptions,
	replayBodyHash,
} from "@joaofnds/flume/operator";

export const orders = new Topic("orders.placed");
const codec = new JsonCodec();
export type OrderEffect = "ship" | "audit";
/** Taken from the predecessor's independently retained native and settlement evidence. */
export interface CommittedOrderPosition {
	readonly generation: string;
	readonly position: string;
	readonly eventId: string;
	readonly orderId: string;
	readonly effect: OrderEffect;
}

/** The host owns this database, including the outbox entries in its transactions. */
export class OrderService {
	readonly outbox: ReplayIntentStore;

	constructor(directory: string, policy?: ReplayOptions, clock?: ReplayClock) {
		this.outbox = ReplayIntentStore.open(directory, policy, clock);
		using db = new DatabaseSync(this.outbox.statePath);
		db.exec(`
			CREATE TABLE IF NOT EXISTS orders (
				id TEXT PRIMARY KEY, placed_at INTEGER NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS order_effect_receipts (
				effect TEXT NOT NULL, event_id TEXT NOT NULL, order_id TEXT NOT NULL,
				valid_until INTEGER, PRIMARY KEY (effect, event_id)
			) STRICT;
			CREATE TABLE IF NOT EXISTS order_actions (
				sequence INTEGER PRIMARY KEY, effect TEXT NOT NULL, event_id TEXT NOT NULL, order_id TEXT NOT NULL
			) STRICT;
		`);
	}

	placeOrder(orderId: string, placedAt: Date) {
		const id = new EventId({ producer: "checkout", value: orderId });
		const timestamp = placedAt.getTime();
		const body = new Envelope({
			id,
			dispatchedAt: new Date(timestamp),
			payload: codec.encode(orderId),
		}).toBytes();
		return this.outbox.accept(
			{
				requestId: orderId,
				episode: id.key(),
				eventId: id.key(),
				destination: orders.key(),
				bodyHash: replayBodyHash(body),
			},
			body,
			(db) => {
				db.prepare("INSERT INTO orders(id, placed_at) VALUES (?, ?)").run(
					orderId,
					timestamp,
				);
			},
		);
	}

	relay(sender: {
		sendLive(topic: Topic, attempt: ReplayAttempt): Promise<void>;
	}) {
		return this.outbox.relay((attempt) => sender.sendLive(orders, attempt));
	}

	/** Check before enabling any restored producer or consumer, with old writers fenced. */
	uncovered(positions: readonly CommittedOrderPosition[]) {
		using db = new DatabaseSync(this.outbox.statePath, { readOnly: true });
		const committed = db.prepare(`SELECT 1 FROM order_effect_receipts r
			WHERE r.effect=? AND r.event_id=? AND r.order_id=?
			AND (r.valid_until IS NULL OR r.valid_until>?) AND EXISTS
			(SELECT 1 FROM order_actions a WHERE a.effect=r.effect AND a.event_id=r.event_id AND a.order_id=r.order_id)`);
		const now = Date.now();
		return positions.filter(
			(p) => !committed.get(p.effect, p.eventId, p.orderId, now),
		);
	}

	recordAction(effect: OrderEffect, eventId: string, orderId: string) {
		using db = new DatabaseSync(this.outbox.statePath, { timeout: 1000 });
		db.exec("BEGIN IMMEDIATE");
		try {
			const saved = db
				.prepare(
					"INSERT INTO order_effect_receipts(effect,event_id,order_id) VALUES (?, ?, ?) ON CONFLICT(effect,event_id) DO NOTHING",
				)
				.run(effect, eventId, orderId);
			if (saved.changes) {
				db.prepare(
					"INSERT INTO order_actions(effect,event_id,order_id) VALUES (?,?,?)",
				).run(effect, eventId, orderId);
			} else if (
				db
					.prepare(
						"SELECT order_id FROM order_effect_receipts WHERE effect=? AND event_id=?",
					)
					.get(effect, eventId)?.order_id !== orderId
			) {
				throw new Error("event identity already bound to a different order");
			}
			db.exec("COMMIT");
			return Boolean(saved.changes);
		} catch (cause) {
			db.exec("ROLLBACK");
			throw cause;
		}
	}
}
