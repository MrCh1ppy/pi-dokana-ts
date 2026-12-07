import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "smol-toml";
import { roleIds } from "./roles.mjs";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const table = value => value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);

function readConfig(path) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  try { return parse(text); }
  catch (error) {
    const header = text.split(/\r?\n/).slice(0, error.line).findLast(line => /^\s*\[/.test(line));
    const role = header?.match(/^\s*\[\s*agents\s*\.\s*["']?([\w-]+)/)?.[1];
    throw new Error(`${path}:${error.line}:${error.column}${role ? ` (agents.${role})` : ""}: ${error.message.split("\n")[0]}`, { cause: error });
  }
}

export function loadConfig(cwd) {
  const agents = Object.create(null);
  const global = process.env.PI_DOKANA_CONFIG ?? join(homedir(), ".pi/agent/pi-dokana.toml");
  for (const path of [global && resolve(cwd, global), join(cwd, ".pi-dokana.toml")].filter(Boolean)) {
    const config = readConfig(path);
    for (const key of Object.keys(config)) {
      if (key !== "agents") throw new Error(`${path}: unknown top-level key ${key}`);
    }
    if (!Object.hasOwn(config, "agents")) continue;
    if (!table(config.agents)) throw new Error(`${path}: agents must be a table`);
    for (const [role, fields] of Object.entries(config.agents)) {
      const location = `${path}: agents.${role}`;
      if (!roleIds.includes(role)) throw new Error(`${location}: unknown role`);
      if (!table(fields)) throw new Error(`${location}: expected a table`);
      const agent = agents[role] ??= {};
      for (const [key, value] of Object.entries(fields)) {
        if (key === "model") {
          if (typeof value !== "string" || !/^[^\s/]+\/\S+$/.test(value)) throw new Error(`${location}.model: expected provider/modelId`);
          agent.model = value;
          agent.modelPath = path;
        } else if (key === "thinking") {
          if (!levels.includes(value)) throw new Error(`${location}.thinking: expected ${levels.join("/")}`);
          agent.thinking = value;
        } else throw new Error(`${location}.${key}: unknown field`);
      }
    }
  }
  return agents;
}

export function resolveRole(agents, role, ctx) {
  const agent = agents[role];
  let model = ctx.model;
  if (agent?.model) {
    const slash = agent.model.indexOf("/");
    model = ctx.modelRegistry.find(agent.model.slice(0, slash), agent.model.slice(slash + 1));
    if (!model) throw new Error(`${agent.modelPath}: agents.${role}.model: model not found: ${agent.model}`);
  }
  return { model, thinkingLevel: agent?.thinking ?? "off" };
}
