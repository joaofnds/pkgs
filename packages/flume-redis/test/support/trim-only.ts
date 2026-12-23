export function trimOnly(stream: string): readonly string[] {
	return ["~*", "&*", "+@all", "-xtrim", `(~${stream} +xtrim)`];
}
