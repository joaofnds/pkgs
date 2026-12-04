import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	NameKind,
	ParkingAddress,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";

type Props = ConstructorParameters<typeof ParkingAddress>[0];

describe(ParkingAddress, () => {
	const topic = new Topic("orders");
	const competing: Props = {
		topic,
		namespace: "billing",
		subscription: "charge",
		delivery: DeliveryMode.Competing,
	};
	const broadcast: Props = {
		topic,
		namespace: "billing",
		subscription: "charge",
		delivery: DeliveryMode.Broadcast,
		instanceId: "0123456789abcdef",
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

	it("differs between broadcast members", () => {
		const member = new ParkingAddress(broadcast);

		const other = new ParkingAddress({
			...broadcast,
			instanceId: "fedcba9876543210",
		});

		expect(member.equals(other)).toBe(false);
	});

	it("equals an address with the same parts", () => {
		expect(
			new ParkingAddress(competing).equals(new ParkingAddress(competing)),
		).toBe(true);
	});

	it.each<[string, Props, string]>([
		[
			"an unknown delivery mode",
			{ ...competing, delivery: "fanout" as DeliveryMode },
			"delivery",
		],
		[
			"a competing address with an instance",
			{ ...competing, instanceId: "0123456789abcdef" },
			"instanceId",
		],
		[
			"a broadcast address without an instance",
			{ ...broadcast, instanceId: undefined },
			"instanceId",
		],
		["an empty instance", { ...broadcast, instanceId: "" }, "instanceId"],
		[
			"an uppercase instance",
			{ ...broadcast, instanceId: "0123456789ABCDEF" },
			"instanceId",
		],
		[
			"a 15-character instance",
			{ ...broadcast, instanceId: "0123456789abcde" },
			"instanceId",
		],
		[
			"a 17-character instance",
			{ ...broadcast, instanceId: "0123456789abcdef0" },
			"instanceId",
		],
	])("refuses %s, naming the part", (_, props, part) => {
		expect(() => new ParkingAddress(props)).toThrow(
			anError(InvalidFlumeConfigurationError, {
				field: `parking.${part}`,
			}),
		);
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
