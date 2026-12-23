import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class DropsPublishes extends BrokerDecorator {
	override async publish(): Promise<void> {}
}
