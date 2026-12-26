export interface Message {
	readonly id: string;
	readonly message: Readonly<Record<string, string>>;
}
