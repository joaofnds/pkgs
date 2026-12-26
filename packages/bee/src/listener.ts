import { OnBackgroundEventOptions } from "./types";

export interface BeeListenerProps {
	readonly event: string;
	readonly target: string;
	readonly options: OnBackgroundEventOptions;
}

export class BeeListener {
	readonly event: string;
	readonly target: string;
	readonly targetedEvent: string;
	readonly options: OnBackgroundEventOptions;

	constructor(props: BeeListenerProps) {
		this.event = props.event;
		this.target = props.target;
		this.targetedEvent = `background:${props.event}:${props.target}`;
		this.options = props.options;
	}
}
