import { BrokerDecorator } from "./broker-decorator";

export class DropsPublishes extends BrokerDecorator {
	override async publish(): Promise<void> {}
}
