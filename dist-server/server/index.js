#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpathSync, watch } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import { z } from "zod";
import { graphReader, location, operation, queries } from "./graph.js";
import { packageRoot, parseCli, parseModelOptions } from "./cli.js";
import { ask, question, story, storyRequest } from "./story.js";
import { openProject, ProjectError } from "./project.js";
import { semanticDocument } from "./semantics.js";
import { nodeReferences } from "./references.js";
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(4096);
const syncRequest = z.strictObject({
    revision,
    edits: z.array(z.strictObject({ id, value: z.string().max(8192) })).max(512),
});
const section = z.string().max(4096);
const sectionRequest = z.strictObject({ revision, section });
const semanticRequest = z.strictObject({ revision, section: section.default(""), flowId: id.optional() });
const referencesRequest = z.strictObject({ revision, locations: z.array(location).min(1).max(24) });
const graphRequest = z.strictObject({ revision, operation, input: z.unknown() });
function watchProject(directory, buildDir) {
    const controller = new AbortController();
    let rawVersion = randomUUID();
    let version = rawVersion;
    let timer;
    let burstStart = 0;
    function close() {
        clearTimeout(timer);
        controller.abort();
    }
    function changed() {
        // Invalidate scan reuse immediately, even during a burst of changes.
        rawVersion = randomUUID();
        if (timer) {
            // A continuous build must not postpone notification indefinitely.
            if (Date.now() - burstStart < 1000)
                timer.refresh();
            return;
        }
        burstStart = Date.now();
        timer = setTimeout(() => {
            version = rawVersion;
            timer = undefined;
        }, 150).unref();
    }
    try {
        for (const path of new Set(buildDir ? [directory, buildDir] : [directory])) {
            watch(path, { recursive: true, persistent: false, signal: controller.signal }, (_, file) => {
                // Keep .gitignore, directory renames and events without a filename.
                // Watch the opted-in build tree separately, even under an excluded folder.
                const head = file && /^\.git[\\/](?:HEAD|packed-refs|refs[\\/]heads[\\/].+)$/.test(file);
                if (!head && file && /(^|[\\/])(?:\.git|node_modules|__pycache__|coverage|decodegraph-cache-\d+)(?:[\\/]|$)/i.test(file))
                    return;
                // Match the scanner's exception for tracked CMake modules under Build/.
                if (path !== buildDir && file && file.split(/[\\/]/).slice(0, -1).some(name => name !== "Build" && /^(?:dist|build|out|target|cmake-build-.*)$/i.test(name)))
                    return;
                if (file && /\.(?:log|swp|tmp)$/i.test(file))
                    return;
                changed();
            }).on("error", close);
        }
    }
    catch (error) {
        close();
        throw error;
    }
    return {
        close,
        rawVersion: () => rawVersion,
        version() {
            if (controller.signal.aborted)
                throw new ProjectError(503, "File watching stopped. Restart decodegraph.");
            return version;
        },
    };
}
export async function queryGraph(reader, name, input) {
    if (name === "links") {
        const { from, to, section } = queries.links.parse(input);
        return reader.links(from, to, section);
    }
    if (name === "show" || name === "edges") {
        const { symbol, section } = queries[name].parse(input);
        return reader[name](symbol, section);
    }
    if (name === "change_impact") {
        const { section } = queries.change_impact.parse(input);
        return reader.impact(section);
    }
    return { hits: await reader.query(name, input) };
}
export async function createApp(directory, fetcher = fetch, options = {}) {
    const model = options.provider !== undefined || options.model !== undefined ? parseModelOptions(options) : undefined;
    const chat = model ? { ...model, fetch: fetcher } : undefined;
    const project = await openProject(directory, options.buildDir);
    const app = express();
    app.disable("x-powered-by");
    app.disable("etag");
    app.use((req, res, next) => {
        const host = req.get("host");
        const port = req.socket.localPort;
        const origin = req.get("origin");
        if ((host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
            || ((origin !== undefined || req.method === "POST") && origin !== `http://${host}`)) {
            throw new ProjectError(403, "Loopback and same-origin requests only.");
        }
        res.set("X-Content-Type-Options", "nosniff");
        res.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
        next();
    });
    app.use("/api", (req, res, next) => {
        res.set("Cache-Control", "no-store");
        if (req.get("X-decodegraph") !== "1")
            throw new ProjectError(403, "Missing decodegraph header.");
        if (req.method !== "GET" && req.method !== "POST")
            throw new ProjectError(405, "Method not allowed.");
        if (req.method === "POST" && !req.is("application/json"))
            throw new ProjectError(415, "Expected JSON.");
        if (req.originalUrl.includes("?"))
            throw new ProjectError(400, "Query parameters not supported.");
        next();
    });
    const json = express.json({ limit: "128kb", inflate: false });
    const monitor = options.watch ? watchProject(directory, options.buildDir) : undefined;
    if (monitor) {
        // Express returns the HTTP server from listen; it doesn't forward close events.
        const listen = app.listen;
        app.listen = (...args) => {
            const server = Reflect.apply(listen, app, args);
            server.once("close", monitor.close);
            server.once("error", monitor.close);
            return server;
        };
        app.get("/api/watch", (_req, res) => res.json({ version: monitor.version() }));
    }
    async function loadSnapshot(revision, edits, section) {
        // Capture before scanning so a change during the scan triggers another poll.
        const watchVersion = monitor?.version();
        const data = edits ? await project(revision, edits)
            : await project(revision, undefined, section, monitor?.rawVersion());
        // The browser only needs navigation IDs. Fetch the heavier source model
        // separately rather than transferring all symbol uses on every refresh.
        const { semantic: _index, ...view } = data;
        // Without a provider the browser hides Chat.
        return { ...view, explanationProvider: chat?.provider, ...(watchVersion !== undefined && { watch: true, watchVersion }) };
    }
    app.get("/api/project", async (_req, res) => {
        res.json(await loadSnapshot());
    });
    app.post("/api/section", json, async (req, res) => {
        const { revision, section } = sectionRequest.parse(req.body);
        res.json(await loadSnapshot(revision, undefined, section));
    });
    app.post("/api/sync", json, async (req, res) => {
        const { revision, edits } = syncRequest.parse(req.body);
        res.json(await loadSnapshot(revision, edits));
    });
    function readerFor(revision) {
        const version = monitor?.rawVersion() ?? randomUUID();
        return graphReader(section => project(revision, undefined, section, version));
    }
    app.post("/api/semantic", json, async (req, res) => {
        const { revision, section, flowId } = semanticRequest.parse(req.body);
        const snapshot = await readerFor(revision).read(section);
        const flow = flowId ? snapshot.flows.find(f => f.id === flowId && f.kind === "logic" && f.ownerSymbolId) : undefined;
        if (flowId && !flow)
            throw new ProjectError(404, "Unknown semantic workflow.");
        res.json(semanticDocument(snapshot, flow));
    });
    app.post("/api/references", json, async (req, res) => {
        const { revision, locations } = referencesRequest.parse(req.body);
        res.json(await nodeReferences(readerFor(revision), locations));
    });
    app.post("/api/graph", json, async (req, res) => {
        const body = graphRequest.parse(req.body);
        res.json(await queryGraph(readerFor(body.revision), body.operation, body.input));
    });
    if (chat) {
        app.post("/api/ask", json, async (req, res) => {
            const body = question.extend({ revision }).parse(req.body);
            res.json(await ask(readerFor(body.revision), chat, body));
        });
        app.post("/api/story", json, async (req, res) => {
            const body = storyRequest.extend({ revision }).parse(req.body);
            res.json(await story(readerFor(body.revision), chat, body));
        });
    }
    app.use("/api", () => { throw new ProjectError(404, "Unknown API route."); });
    app.use(express.static(resolve(packageRoot, "dist")));
    const errors = (error, _req, res, next) => {
        if (res.headersSent)
            return next(error);
        if (error instanceof ProjectError) {
            res.status(error.status).json({ error: error.message });
        }
        else if (error instanceof z.ZodError || error.status === 400) {
            res.status(400).json({ error: "Invalid request body." });
        }
        else if (error.status === 413 || error.status === 415) {
            res.status(error.status).json({ error: "Request too large or unsupported encoding." });
        }
        else {
            res.status(500).json({ error: "Could not process the project. Check the folder and permissions." });
        }
    };
    app.use(errors);
    return app;
}
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
    try {
        const { directory, port, ...options } = parseCli(process.argv.slice(2));
        const app = await createApp(directory, fetch, options);
        app.listen(port, "127.0.0.1", error => {
            if (error) {
                console.error(`Could not listen on 127.0.0.1:${port}.`);
                process.exitCode = 1;
            }
            else {
                console.log(`decodegraph: http://127.0.0.1:${port}${options.watch ? " (watching)" : ""}${options.provider ? "" : " (agent off)"}`);
            }
        });
    }
    catch {
        console.error("Usage: npm start -- [project] [--watch] [--port 3849] [--build-dir path] [--provider <provider>] [--model <name>]");
        console.error("Choose readable, non-symlink directories and a port from 1 to 65535.");
        process.exitCode = 1;
    }
}
