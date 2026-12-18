/**
 * Model-facing argument compatibility shared by the built-in file and shell tools:
 * common argument spellings from other harnesses, and missing-argument errors that list every parameter.
 */

/** Common path parameter spellings. */
export const PATH_ALIASES = {
	file_path: "path",
	filePath: "path",
	filename: "path",
	file: "path",
	absolute_path: "path",
};

/**
 * Copy `args`, renaming aliased keys to the tool's parameter names. An existing target key wins;
 * unknown keys are left for schema validation. Non-object arguments pass through unchanged.
 */
export function aliasArguments(args: unknown, aliases: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const record = args as Record<string, unknown>;
	const present = Object.keys(aliases).filter((from) => from in record);
	if (present.length === 0) return args;
	const out: Record<string, unknown> = { ...record };
	for (const from of present) {
		const to = aliases[from]!;
		if (!(to in out)) out[to] = out[from];
		delete out[from];
	}
	return out;
}

/**
 * Fail early when a required argument is missing, naming every expected parameter instead of only
 * the missing one. Non-object arguments pass through so schema validation reports them.
 */
export function requireArguments(
	tool: string,
	args: unknown,
	params: Record<string, string>,
	required: string[],
): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((key) => !(key in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((name) => `"${name}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((name) => `"${name}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}
