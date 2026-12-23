import { ContractFixture } from "../contract-fixture";
import { InstanceOptions } from "../drivers/case-instances";

export async function declareLateReader(
	fixture: ContractFixture,
	options?: InstanceOptions,
): Promise<void> {
	const declaring = fixture.instance(options);

	declaring.on(fixture.subscription("late"), fixture.handler(), {
		from: "retained",
	});
	await declaring.declare();
}
