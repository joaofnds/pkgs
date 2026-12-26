import { Event, HandlerContext } from "../index";
import { HeldHandler } from "./held-handler";

export class EmittingHandler extends HeldHandler {
	constructor(private readonly emit: () => Promise<string>) {
		super();
	}

	override async handle(event: Event, context: HandlerContext): Promise<void> {
		await super.handle(event, context);
		await this.emit();
	}
}
