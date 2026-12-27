// `boundry mcp`: the catalogue's commands as MCP tools over stdio (JSON-RPC 2.0, one message per line).
// A tool call becomes the same argv a person would type and runs through the same main(), so authority (the server's),
// validation, output and exit codes are those of the CLI. The MCP layer adds three restrictions of its own:
//   - no --url: a tool call cannot send the configured credential to another host;
//   - --output must stay inside the working directory;
//   - write tools act only with `confirm: true` (otherwise the CLI answers "needs input", exit 3).
import { createInterface } from "node:readline";
import { isAbsolute, normalize } from "node:path";
import { Readable } from "node:stream";
import { COMMANDS, type Command, type Flag } from "./catalogue.ts";
import type { Io } from "./main.ts";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const toolName = (c: Command) => c.path.replace(/ /g, "_");
const offered = (c: Command): Flag[] => c.flags.filter((f) => f.mcp !== false);

export interface McpTool {
  name: string; title: string; description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  annotations: { title: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

/** The tool list, derived from the catalogue. */
export function mcpTools(): McpTool[] {
  return COMMANDS.filter((c) => c.mcp).map((c) => {
    const properties: Record<string, unknown> = {}, required: string[] = [];
    const add = (name: string, schema: unknown) => {
      if (properties[name]) throw new Error(`catalogue: ${c.path} has two inputs named ${name}`);
      properties[name] = schema;
    };
    for (const a of c.args) { add(a.name.toLowerCase(), { type: "string", description: a.summary }); if (a.required) required.push(a.name.toLowerCase()); }
    for (const f of offered(c)) {
      if (f.name === "yes") { add("confirm", { type: "boolean", description: "must be true for the command to act" }); continue; }
      const v = f.value;
      add(f.name, !v ? { type: "boolean", description: f.summary }
        : v.type === "integer" ? { type: "integer", description: f.summary, ...(v.min !== undefined ? { minimum: v.min } : {}), ...(v.max !== undefined ? { maximum: v.max } : {}) }
        : { type: "string", description: f.summary, ...(v.values ? { enum: v.values } : {}) });
    }
    const write = c.effect === "write";
    const title = `boundry ${c.path}`;
    return {
      name: toolName(c), title,
      description: `${c.summary}.${c.capability ? ` Needs capability ${c.capability}.` : ""} Result: {"exitCode", "result"}; exit codes as in \`boundry help\`.`,
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      annotations: { title, readOnlyHint: !write, destructiveHint: write, idempotentHint: !write, openWorldHint: false },
    };
  });
}

class InvalidParams extends Error {}

/** Arguments → the argv a person would type. Checked against the tool's schema first. */
export function argvFor(name: string, args: Record<string, unknown>): string[] {
  const c = COMMANDS.find((x) => x.mcp && toolName(x) === name);
  if (!c) throw new InvalidParams(`unknown tool ${name}`);
  const tool = mcpTools().find((t) => t.name === name)!;
  for (const k of Object.keys(args)) if (!(k in tool.inputSchema.properties)) throw new InvalidParams(`unknown argument ${k}`);
  for (const k of tool.inputSchema.required) if (typeof args[k] !== "string" || !args[k]) throw new InvalidParams(`missing argument ${k}`);
  const argv = c.path.split(" ");
  for (const a of c.args) {
    const v = args[a.name.toLowerCase()];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.startsWith("-")) throw new InvalidParams(`${a.name.toLowerCase()} must be a string that does not start with '-'`);
    argv.push(v);
  }
  for (const f of offered(c)) {
    const key = f.name === "yes" ? "confirm" : f.name;
    const v = args[key];
    if (v === undefined || v === false) continue;
    if (!f.value) { if (v !== true) throw new InvalidParams(`${key} must be a boolean`); argv.push(`--${f.name}`); continue; }
    if (f.value.type === "integer" ? !Number.isInteger(v) : typeof v !== "string") throw new InvalidParams(`${key} must be ${f.value.type === "integer" ? "an integer" : "a string"}`);
    if (f.name === "output") {
      const p = normalize(String(v));
      if (isAbsolute(p) || p === ".." || p.startsWith("../")) throw new InvalidParams("output must be a path inside the working directory");
    }
    argv.push(`--${f.name}=${String(v)}`);
  }
  return [...argv, "--json"];
}

type Exec = (argv: string[], io: Io) => Promise<number>;

/** Serve until stdin closes. Returns the process exit code. */
export async function serveMcp(io: Io, exec: Exec, version = "0"): Promise<number> {
  const send = (m: unknown) => io.out(JSON.stringify(m));
  const rl = createInterface({ input: io.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
    const { id, method, params } = msg ?? {};
    if (id === undefined || id === null) continue; // notifications (initialized, cancelled): nothing to answer
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });
    if (method === "initialize") {
      const asked = params?.protocolVersion;
      reply({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "boundry", version },
        instructions: "Boundry CI as tools. Each tool runs the `boundry` command of the same name; the control plane decides what the configured credential may do." });
    } else if (method === "ping") reply({});
    else if (method === "tools/list") reply({ tools: mcpTools() });
    else if (method === "tools/call") {
      let argv: string[];
      try { argv = argvFor(String(params?.name ?? ""), params?.arguments ?? {}); } catch (e) {
        if (e instanceof InvalidParams) { fail(-32602, e.message); continue; }
        throw e;
      }
      // One call at a time keeps results in request order on a single stream; calls are short (no --follow).
      let out = "";
      const code = await exec(argv, { ...io, out: (s) => { out += s; }, err: () => {}, stdin: emptyStdin() });
      let result: unknown;
      try { result = JSON.parse(out); } catch { result = out; }
      reply({ content: [{ type: "text", text: JSON.stringify({ exitCode: code, result }) }], isError: code !== 0 });
    } else fail(-32601, `method not found: ${method}`);
  }
  return 0;
}

const emptyStdin = (): Io["stdin"] => Readable.from([]) as unknown as Io["stdin"];
