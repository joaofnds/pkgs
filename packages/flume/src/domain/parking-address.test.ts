import { describe, expect, it } from "bun:test";
import { InvalidNameError, NameKind, ParkingAddress, Topic } from "../index";
import { anError } from "../test-support/an-error";

type Props = ConstructorParameters<typeof ParkingAddress>[0];

describe(ParkingAddress, () => {
	const topic = new Topic("orders");
	const competing: Props = {
		topic,
		namespace: "billing",
		subscription: "charge",
	};
	it.each<[string, Partial<Props>]>([
		["topic", { topic: new Topic("payments") }],
		["namespace", { namespace: "shipping" }],
		["subscription", { subscription: "refund" }],
	])("differs from an address with another %s", (_, change) => {
		const address = new ParkingAddress(competing);

		const other = new ParkingAddress({ ...competing, ...change });

		expect(address.equals(other)).toBe(false);
	});

	it("equals an address with the same parts", () => {
		expect(
			new ParkingAddress(competing).equals(new ParkingAddress(competing)),
		).toBe(true);
	});

	it.each<[NameKind, Partial<Props>]>([
		["subscription", { subscription: "Charge" }],
		["namespace", { namespace: "billing:eu" }],
	])("refuses an ill-formed %s name", (kind, change) => {
		expect(() => new ParkingAddress({ ...competing, ...change })).toThrow(
			anError(InvalidNameError, { kind }),
		);
	});
});
