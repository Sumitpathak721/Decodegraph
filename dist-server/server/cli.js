import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
export const packageRoot = basename(resolve(import.meta.dirname, "..")) === "dist-server"
    ? resolve(import.meta.dirname, "..", "..")
    : resolve(import.meta.dirname, "..");
const directory = z.string().min(1).max(4096).regex(/^[^\0\r\n]+$/).transform(path => resolve(path));
const port = z.string().regex(/^[1-9]\d{0,4}$/).transform(Number).pipe(z.number().max(65535));
const modelName = z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*)*$/);
export function parseModelOptions(options) {
    const provider = z.enum(["ollama", "openai"]).default("ollama").parse(options.provider);
    const model = modelName.parse(options.model ?? (provider === "ollama" ? "qwen3-coder:30b" : undefined));
    return { provider, model };
}
export function parseCli(args) {
    const command = args[0] === "run" || args[0] === "watch" ? args[0] : undefined;
    const { values, positionals, tokens } = parseArgs({
        args: command ? args.slice(1) : args, allowPositionals: true, tokens: true,
        options: {
            watch: { type: "boolean" },
            port: { type: "string" },
            "build-dir": { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
        },
    });
    const options = tokens.filter(token => token.kind === "option");
    if (positionals.length > 1 || options.length !== Object.keys(values).length) {
        throw new Error("Specify one project and each option at most once.");
    }
    const model = values.provider !== undefined || values.model !== undefined ? parseModelOptions(values) : undefined;
    return {
        directory: directory.parse(positionals[0] ?? resolve(packageRoot, "example")),
        port: port.parse(values.port ?? "3849"),
        watch: (values.watch ?? false) || command === "watch",
        buildDir: directory.optional().parse(values["build-dir"]),
        ...model,
    };
}
