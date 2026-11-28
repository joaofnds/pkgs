import { expect, it } from "bun:test";
import { snapshotPressureInventory } from "./redis-pressure-retirement";

it("retains every old native identity through a complete substitution of the largest qualified pressure fleet", () => {
	const ids = Array.from({ length: 129 }, (_, i) =>
		i.toString(16).padStart(40, "0"),
	);
	const origins = ids.slice(0, 64);
	const eligible = ids.slice(64, 128);
	const inventory = {
		runIds: ids.slice(0, -1),
		reference: "qualified-inventory",
	};
	expect(
		snapshotPressureInventory(inventory, origins, eligible).runIds,
	).toEqual(inventory.runIds);
	const overlap = [...eligible.slice(0, 63), origins[0]];
	const retained = [...origins, ...eligible.slice(0, 63)];
	expect(
		snapshotPressureInventory(
			{ ...inventory, runIds: retained },
			origins,
			overlap,
		).runIds,
	).toEqual(retained);
	expect(() =>
		snapshotPressureInventory({ ...inventory, runIds: ids }, origins, eligible),
	).toThrow();
	expect(() =>
		snapshotPressureInventory(
			{ ...inventory, runIds: ids.slice(1) },
			origins,
			eligible,
		),
	).toThrow();
	expect(() =>
		snapshotPressureInventory(inventory, origins, [...eligible, origins[0]]),
	).toThrow();
	expect(
		snapshotPressureInventory({ ...inventory, runIds: origins }, origins, [])
			.runIds,
	).toEqual(origins);
});
