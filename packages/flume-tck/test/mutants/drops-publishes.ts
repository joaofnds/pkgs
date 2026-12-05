import { BrokerDecorator } from "../../src/broker-decorator";

export class DropsPublishes extends BrokerDecorator {
	override async publish(): Promise<void> {}
}
