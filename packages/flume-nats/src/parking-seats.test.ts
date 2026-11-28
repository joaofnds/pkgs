import { expect, it, jest, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { Socket } from "node:net";
import { idleParkingGrantMs, ParkingSeats } from "./parking-seats";

it("returns idle surplus while retaining the pool unit just released by a busy handler", async () => {
	jest.useFakeTimers({ now: 0 });
	const clock = spyOn(performance, "now").mockImplementation(() => Date.now());
	const socket = new Socket();
	try {
		const returns: number[] = [];
		const purchases: number[] = [];
		const seats = new ParkingSeats(4, 64, async (_socket, rows) => {
			returns.push(...rows.map((row) => row.through));
		});
		const take = async () => {
			const seat = await seats.take(socket, 1000, async (_token, units) => {
				purchases.push(units);
				return {
					units,
					status: "confirmed",
					pooled: true,
					expires: performance.now() + 30000,
					allocatedAt: purchases.length,
				};
			});
			assert.ok(seat);
			return seat;
		};
		const held = await take();
		seats.release(await take());
		for (const at of [25, 50, 75, idleParkingGrantMs - 2]) {
			await jest.advanceTimersByTime(at - performance.now());
			seats.release(await take());
		}
		await jest.advanceTimersByTime(2);
		expect(returns).toEqual([2]);
		const next = await take();
		expect(next.grant).toBe(held.grant);
		expect(purchases).toEqual([4]);
		seats.release(next);
		await jest.advanceTimersByTime(idleParkingGrantMs - 1);
		expect(returns).toEqual([2]);
		await jest.advanceTimersByTime(1);
		expect(returns).toEqual([2, 3]);
		seats.release(held);
		await jest.advanceTimersByTime(idleParkingGrantMs);
		expect(returns).toEqual([2, 3, 4]);
	} finally {
		socket.destroy();
		clock.mockRestore();
		jest.useRealTimers();
	}
});
