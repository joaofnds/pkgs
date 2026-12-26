import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { EventEmitter2 } from "@nestjs/event-emitter";

import { BeeModule } from "../src";
import { BeeApp } from "./support/bee-app";
import { BrokenStart } from "./support/broken-start";
import { ChargeCard } from "./support/charge-card";
import { OrderOnTheWayOut } from "./support/order-on-the-way-out";
import { ORDER_PLACED } from "./support/order-placed";
import { PackParcel, PARCEL_ORDERED } from "./support/pack-parcel";
import { Price } from "./support/price";
import { PRICE_CHANGED, RefreshPrice } from "./support/refresh-price";
import { IMAGE_UPLOADED, ResizeImage } from "./support/resize-image";
import { SendReceipt } from "./support/send-receipt";
import { SlowStart } from "./support/slow-start";
import { PASSWORD_RESET } from "./support/unprovided-listener";

describe(BeeModule, () => {
	let app: BeeApp;

	afterEach(async () => {
		await app.testing.cleanAllQueues();
		await app.stop();
	});

	describe("with two listeners of one event", () => {
		let chargeCard: ChargeCard;
		let sendReceipt: SendReceipt;

		beforeEach(async () => {
			app = await BeeApp.start([ChargeCard, SendReceipt]);
			chargeCard = app.get(ChargeCard);
			sendReceipt = app.get(SendReceipt);
			await app.testing.pauseAllQueues();
		});

		it("calls none before its job runs", async () => {
			await app.emit(ORDER_PLACED, { orderId: "ord_1" });

			expect(await app.queue(ORDER_PLACED).getWaitingCount()).toBe(2);
			expect([chargeCard.received, sendReceipt.received]).toEqual([[], []]);
		});

		it("gives each every event", async () => {
			await app.emit(ORDER_PLACED, { orderId: "ord_1" });
			await app.emit(ORDER_PLACED, { orderId: "ord_2" });

			await app.drain(ORDER_PLACED);

			const events = [{ orderId: "ord_1" }, { orderId: "ord_2" }];
			expect([chargeCard.received, sendReceipt.received]).toEqual([
				events,
				events,
			]);
		});

		describe("when one fails", () => {
			const failure = new Error("card declined");

			beforeEach(async () => {
				chargeCard.failWith(failure);
				await app.emit(ORDER_PLACED, { orderId: "ord_1" });
				await app.drain(ORDER_PLACED);
			});

			it("retries that one alone", () => {
				expect(chargeCard.received).toHaveLength(2);
				expect(sendReceipt.received).toHaveLength(1);
			});

			it("logs the cause of each failure", () => {
				expect(app.logger.errors).toEqual([
					{ message: "ChargeCard.charge failed on attempt 1", cause: failure },
					{ message: "ChargeCard.charge failed on attempt 2", cause: failure },
				]);
			});
		});
	});

	describe("when a listener asks for a class with fromPlain", () => {
		it("gives it an instance", async () => {
			app = await BeeApp.start([RefreshPrice]);
			await app.emit(PRICE_CHANGED, { cents: 4200 });

			await app.drain(PRICE_CHANGED);

			expect(app.get(RefreshPrice).received).toEqual([new Price(4200)]);
		});
	});

	describe("with worker options for an event", () => {
		it("runs as many of its jobs at once as they allow", async () => {
			app = await BeeApp.start([ResizeImage], {
				eventWorkerOptions: new Map([[IMAGE_UPLOADED, { concurrency: 2 }]]),
			});
			await app.emit(IMAGE_UPLOADED, "a.png");
			await app.emit(IMAGE_UPLOADED, "b.png");

			await app.drain(IMAGE_UPLOADED);

			expect(await app.queue(IMAGE_UPLOADED).getCompletedCount()).toBe(2);
		});
	});

	describe("job options", () => {
		const defaultJobOptions = { attempts: 3 };

		it.each([
			{ source: "bee itself", event: IMAGE_UPLOADED, options: {}, attempts: 5 },
			{
				source: "the module",
				event: IMAGE_UPLOADED,
				options: { defaultJobOptions },
				attempts: 3,
			},
			{
				source: "the listener before the module",
				event: PRICE_CHANGED,
				options: { defaultJobOptions },
				attempts: 1,
			},
		])(
			"takes the number of attempts from $source",
			async ({ event, options, attempts }) => {
				app = await BeeApp.start([], { ...options, enableWorkers: false });

				await app.emit(event, {});

				const stored = await app.queue(event).getWaiting();
				expect(stored.map((job) => job.opts.attempts)).toEqual([attempts]);
			},
		);
	});

	describe("without listeners", () => {
		it("stores no job", async () => {
			app = await BeeApp.start([], {
				enableListeners: false,
				enableWorkers: false,
			});

			await app.emit(ORDER_PLACED, { orderId: "ord_1" });

			expect(await app.queue(ORDER_PLACED).getWaitingCount()).toBe(0);
		});
	});

	describe("when jobs have a priority", () => {
		it("drains every one of them", async () => {
			const orders = Array.from({ length: 20 }, (_, orderId) => ({ orderId }));
			app = await BeeApp.start([SendReceipt], {
				defaultJobOptions: { priority: 1 },
			});
			await app.testing.pauseAllQueues();
			await Promise.all(orders.map((order) => app.emit(ORDER_PLACED, order)));

			await app.drain(ORDER_PLACED);

			expect(app.get(SendReceipt).received).toHaveLength(orders.length);
		});
	});

	describe("when an event can't be stored", () => {
		const unserializable = { cents: 1n };

		beforeEach(async () => {
			app = await BeeApp.start([SendReceipt]);
		});

		it("rejects emitAsync", async () => {
			const emitted = app.emit(ORDER_PLACED, unserializable);

			await expect(emitted).rejects.toBeInstanceOf(TypeError);
		});

		it("only logs why for a plain emit", async () => {
			app.get(EventEmitter2).emit(ORDER_PLACED, unserializable);
			await app.logger.untilError("failed to store the jobs of order.placed");
			await setImmediate();

			expect(app.logger.errors).toEqual([
				{
					message: "failed to store the jobs of order.placed",
					cause: expect.any(TypeError),
				},
			]);
		});
	});

	describe("when no module provides a listener", () => {
		it("fails its job with what to do about it", async () => {
			app = await BeeApp.start([]);
			await app.emit(PASSWORD_RESET, {});

			await app.drain(PASSWORD_RESET);

			const failed = await app.queue(PASSWORD_RESET).getFailed();
			expect(failed.map((job) => job.failedReason)).toEqual([
				"UnprovidedListener.sendEmail listens to no event here, so add its class to the providers of a module",
			]);
		});
	});

	describe("when a job waits for an app that still starts", () => {
		beforeEach(async () => {
			const sender = await BeeApp.start([], { enableWorkers: false });
			await sender.testing.resumeAllQueues();
			await sender.emit(PRICE_CHANGED, { cents: 4200 });
			await sender.stop();
		});

		it("runs it once the app has started", async () => {
			app = await BeeApp.start([RefreshPrice, SlowStart]);

			await app.drain(PRICE_CHANGED);

			expect(app.get(RefreshPrice).received).toEqual([new Price(4200)]);
		});

		it("keeps it when the start fails", async () => {
			const broken = await BeeApp.create([RefreshPrice, BrokenStart]);
			await expect(broken.init()).rejects.toBe(BrokenStart.failure);

			await broken.stop();

			app = await BeeApp.start([], { enableWorkers: false });
			expect(await app.queue(PRICE_CHANGED).getWaitingCount()).toBe(1);
		});
	});

	describe("when the app stops while a handler runs", () => {
		it("waits for it before the shutdown hooks", async () => {
			const stopping = await BeeApp.start([PackParcel]);
			const packParcel = stopping.get(PackParcel);
			await stopping.testing.resumeAllQueues();
			await stopping.emit(PARCEL_ORDERED, {});
			await packParcel.started.promise;

			await stopping.stop();

			app = await BeeApp.start([], { enableWorkers: false });
			expect(packParcel.packedBeforeShutdown).toBe(true);
		});
	});

	describe("when an event is emitted while the app stops", () => {
		it("keeps its jobs for the next start", async () => {
			const stopping = await BeeApp.start([OrderOnTheWayOut], {
				enableWorkers: false,
			});

			await stopping.stop();

			app = await BeeApp.start([], { enableWorkers: false });
			expect(await app.queue(ORDER_PLACED).getWaitingCount()).toBe(2);
		});
	});
});
