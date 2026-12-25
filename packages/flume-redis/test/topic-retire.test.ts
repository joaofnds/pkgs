import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { RedisBroker } from "../src/redis-broker";
import { BillingInstances } from "./support/billing-instances";
import { InspectedServer } from "./support/inspected-server";
import { RetiredOrders } from "./support/retired-orders";

describe(RedisBroker, () => {
	const instances = new BillingInstances();
	let server: InspectedServer;

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => instances.stop());

	afterAll(() => server.disconnect());

	describe("when a topic used every way is retired with its subscriptions", () => {
		let orders: RetiredOrders;

		beforeEach(async () => {
			orders = new RetiredOrders(server, instances);
			await orders.use();
			await orders.retire();
		}, 30_000);

		it("keeps its entries, each retired, and the list of its subscriptions beside nothing but publish markers and acknowledged trim throttles", async () => {
			const keys = await orders.keys();

			expect({
				record: keys.filter((key) => orders.recordKeys.includes(key)),
				states: await Promise.all(
					orders.entryKeys.map(async (key) => {
						const entry = await server.entries.at(key);

						return entry.state;
					}),
				),
				others: keys
					.filter((key) => !orders.recordKeys.includes(key))
					.filter((key) => !/:(emit|acktrim):/.test(key)),
			}).toEqual({
				record: Array.from(orders.recordKeys),
				states: ["retired", "retired", "retired"],
				others: [],
			});
		});

		it("keeps only its entries and the list of its subscriptions once the publish markers and acknowledged trim throttles expire", async () => {
			await orders.untilOnlyRecordLeft();

			expect(await orders.keys()).toEqual(Array.from(orders.recordKeys));
		});

		it("ends each subscription of an instance of the previous version as retired", async () => {
			const previous = orders.previousVersion();

			await previous.flume.start();

			expect(
				await Promise.all(
					previous.subscriptions.map((health) => health.terminal),
				),
			).toMatchObject([
				{ status: "terminal", reason: "retired" },
				{ status: "terminal", reason: "retired" },
			]);
		});

		it("lets an instance of the previous version create nothing", async () => {
			const previous = orders.previousVersion();

			await previous.flume.start();
			await Promise.all(
				previous.subscriptions.map((health) => health.terminal),
			);
			await orders.untilOnlyRecordLeft();

			expect(await orders.keys()).toEqual(Array.from(orders.recordKeys));
		});
	});
});
