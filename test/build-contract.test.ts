import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = path.join(PLUGIN_DIR, "manifest.json");
const BUNDLE_PATH = path.join(PLUGIN_DIR, "plugin.js");

const ALLOWED_MANIFEST_KEYS = new Set([
  "id",
  "name",
  "apiVersion",
  "minBuzzVersion",
  "description",
  "updates",
  "discovery",
  "host",
]);

const ALLOWED_DISCOVERY_KEYS = new Set(["category", "tags"]);
const ALLOWED_HOST_KEYS = new Set([
  "agentHooks",
  "agentExecution",
  "agentPromptSections",
  "commands",
  "networkOrigins",
  "federatedIdentity",
  "processes",
  "mcp",
  "files",
  "managedFiles",
  "publicImages",
  "publicPages",
  "webhookGateway",
  "deviceSettingWrites",
  "agentInstructionReads",
  "agentEnv",
]);

describe("Build contract & API v1 manifest", () => {
  it("ships a strict API v1 manifest declaring agy process, commands, MCP, and files", () => {
    const raw = fs.readFileSync(MANIFEST_PATH, "utf8");
    const manifest = JSON.parse(raw) as Record<string, unknown>;

    for (const key of Object.keys(manifest)) {
      assert.ok(ALLOWED_MANIFEST_KEYS.has(key), `Unexpected manifest key "${key}"`);
    }
    assert.equal("version" in manifest, false, "Manifest must not contain a version field");
    assert.equal(manifest.id, "com.iloveitaly.antigravity");
    assert.equal(manifest.name, "Antigravity");
    assert.equal(manifest.apiVersion, 1);
    assert.deepEqual(manifest.updates, { defaultEnabled: true });

    const discovery = manifest.discovery as Record<string, unknown> | undefined;
    assert.ok(discovery && typeof discovery === "object", "manifest.discovery must be an object");
    for (const key of Object.keys(discovery)) {
      assert.ok(ALLOWED_DISCOVERY_KEYS.has(key), `Unexpected discovery key "${key}"`);
    }
    assert.equal(discovery.category, "agents");
    assert.ok(Array.isArray(discovery.tags) && discovery.tags.length > 0 && discovery.tags.length <= 16);
    for (const tag of discovery.tags as unknown[]) {
      assert.equal(typeof tag, "string");
      const bytes = Buffer.byteLength(tag as string, "utf8");
      assert.ok(bytes >= 1 && bytes <= 80, `Invalid tag byte length: ${tag}`);
      assert.equal(/[\x00-\x1f\x7f]/.test(tag as string), false, `Control char in tag: ${tag}`);
    }

    const host = manifest.host as Record<string, unknown> | undefined;
    assert.ok(host && typeof host === "object", "manifest.host must be an object");
    for (const key of Object.keys(host)) {
      assert.ok(ALLOWED_HOST_KEYS.has(key), `Unexpected host key "${key}"`);
    }
    assert.equal(host.mcp, true);
    assert.equal(host.files, true);

    const processes = host.processes as Array<Record<string, unknown>>;
    assert.deepEqual(processes, [
      {
        id: "agy",
        program: "agy",
        args: ["acp", "--process-per-session"],
      },
      {
        id: "agy-mise",
        program: "mise",
        args: ["-q", "exec", "--", "agy", "acp", "--process-per-session"],
      },
      {
        id: "list-sops",
        program: "find",
        args: ["-L", ".", "-maxdepth", "4", "-type", "f", "-name", "*.md"],
      },
    ]);

    const commands = host.commands as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(commands));
    const versionCmd = commands.find((c) => c.id === "agy-version");
    const versionMiseCmd = commands.find((c) => c.id === "agy-version-mise");
    const modelsCmd = commands.find((c) => c.id === "agy-models");
    const modelsMiseCmd = commands.find((c) => c.id === "agy-models-mise");
    const miseVersionCmd = commands.find((c) => c.id === "mise-version");
    assert.ok(versionCmd, "manifest must declare agy-version command");
    assert.equal(versionCmd.program, "agy");
    assert.deepEqual(versionCmd.args, ["--version"]);
    assert.ok(versionMiseCmd, "manifest must declare agy-version-mise command");
    assert.equal(versionMiseCmd.program, "mise");
    assert.deepEqual(versionMiseCmd.args, ["exec", "--", "agy", "--version"]);
    assert.ok(modelsCmd, "manifest must declare agy-models command");
    assert.equal(modelsCmd.program, "agy");
    assert.deepEqual(modelsCmd.args, ["models"]);
    assert.ok(modelsMiseCmd, "manifest must declare agy-models-mise command");
    assert.equal(modelsMiseCmd.program, "mise");
    assert.deepEqual(modelsMiseCmd.args, ["exec", "--", "agy", "models"]);
    assert.ok(
      typeof modelsCmd.maxOutputBytes === "number" &&
        modelsCmd.maxOutputBytes >= 4096 &&
        modelsCmd.maxOutputBytes <= 1048576,
      "agy-models maxOutputBytes must be within Buzz limits",
    );
    assert.ok(miseVersionCmd, "manifest must declare mise-version command");
    assert.equal(miseVersionCmd.program, "mise");
    assert.deepEqual(miseVersionCmd.args, ["--version"]);
    assert.ok(
      typeof miseVersionCmd.maxOutputBytes === "number" &&
        miseVersionCmd.maxOutputBytes >= 1024 &&
        miseVersionCmd.maxOutputBytes <= 1048576,
      "mise-version maxOutputBytes must be within Buzz limits",
    );
  });

  it("emits an unminified single-file ES module with zero runtime imports and classic JSX", () => {
    const code = fs.readFileSync(BUNDLE_PATH, "utf8");

    assert.equal(
      /^\s*import\s+/m.test(code),
      false,
      "plugin.js must contain zero static import statements",
    );
    assert.equal(
      /\bimport\s*\(/.test(code),
      false,
      "plugin.js must contain zero dynamic import() calls",
    );

    assert.equal(/jsx-runtime|jsxDEV|_jsx\(/.test(code), false, "plugin.js must use classic JSX");
    assert.ok(
      code.includes("React.createElement"),
      "plugin.js must compile JSX using classic React.createElement targeting ctx.react",
    );

    const lines = code.split("\n");
    assert.ok(lines.length > 10, "plugin.js must be unminified and human-readable");

    assert.ok(
      Buffer.byteLength(code, "utf8") < 3 * 1024 * 1024,
      "plugin.js must stay below block/buzz-plugins 3 MiB limit",
    );
    assert.equal(/\beval\s*\(/.test(code), false, "plugin.js must not call eval()");
    assert.equal(
      /\bnew\s+Function\s*\(/.test(code),
      false,
      "plugin.js must not call new Function()",
    );
    assert.equal(
      /[A-Za-z0-9+/=]{20480,}/.test(code),
      false,
      "plugin.js must not embed > 20 KiB base64 blobs",
    );
    assert.equal(
      /https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(code),
      false,
      "plugin.js must not contain undeclared external http(s):// origins",
    );
  });

  it("loads cleanly as an ES module exporting inject and apply", async () => {
    const mod = (await import(BUNDLE_PATH)) as Record<string, unknown>;

    assert.equal(typeof mod.apply, "function", "plugin.js must export apply(ctx)");
    assert.ok(Array.isArray(mod.inject), "plugin.js must export inject array");
    assert.deepEqual(mod.inject, ["react", "agents", "host", "conversation"]);
  });

  it("ships a valid icon.png within Buzz plugin-manager size and pixel limits", () => {
    const iconPath = path.join(PLUGIN_DIR, "icon.png");
    const bytes = fs.readFileSync(iconPath);
    assert.ok(bytes.length > 24 && bytes.length <= 1024 * 1024, "icon.png must be <= 1 MiB");
    assert.deepEqual(
      Array.from(bytes.subarray(0, 8)),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "icon.png must have a valid PNG signature",
    );
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    assert.ok(width > 0 && height > 0 && width * height <= 1024 * 1024, "icon.png must fit Buzz 1M pixel cap");
  });
});
