export interface Random {
	fraction(): number;
	id(): string;
	bytes(count: number): Uint8Array;
}
