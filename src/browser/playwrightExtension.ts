import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import path from "node:path";
import type { Browser } from "playwright-core";
import { BrowserAutomationError } from "../oracle/errors.js";

const FACTORY_EXPORT = "__oracleCreateExtensionBrowser";
const FACTORY_DECLARATION = "async function createExtensionBrowser(";

type ExtensionBrowserFactory = (
  channel: string,
  executablePath: string | undefined,
  clientName: string,
) => Promise<Browser>;

interface LoadedCommonJsModule {
  exports: Record<string, unknown>;
  filename: string;
  paths: string[];
  _compile(source: string, filename: string): void;
}

interface CommonJsModuleConstructor {
  new (id?: string): LoadedCommonJsModule;
  _nodeModulePaths(directory: string): string[];
}

export function exposePlaywrightExtensionFactory(source: string): string {
  if (!source.includes(FACTORY_DECLARATION)) {
    throw new BrowserAutomationError(
      "The installed playwright-core version does not expose the expected extension relay.",
      { stage: "playwright-mcp-connect" },
    );
  }
  return `${source}\nmodule.exports.${FACTORY_EXPORT} = createExtensionBrowser;\n`;
}

let cachedFactory: ExtensionBrowserFactory | undefined;

function loadExtensionBrowserFactory(): ExtensionBrowserFactory {
  if (cachedFactory) return cachedFactory;

  const require = createRequire(import.meta.url);
  const bundlePath = require.resolve("playwright-core/lib/coreBundle");
  const source = exposePlaywrightExtensionFactory(readFileSync(bundlePath, "utf8"));
  const ModuleConstructor = Module as unknown as CommonJsModuleConstructor;
  const loaded = new ModuleConstructor(bundlePath);
  loaded.filename = bundlePath;
  loaded.paths = ModuleConstructor._nodeModulePaths(path.dirname(bundlePath));
  loaded._compile(source, bundlePath);

  const factory = loaded.exports[FACTORY_EXPORT];
  if (typeof factory !== "function") {
    throw new BrowserAutomationError(
      "Could not load the Playwright extension relay from playwright-core.",
      { stage: "playwright-mcp-connect" },
    );
  }
  cachedFactory = factory as ExtensionBrowserFactory;
  return cachedFactory;
}

export async function connectPlaywrightExtension(
  token: string,
  clientName: string,
): Promise<Browser> {
  const factory = loadExtensionBrowserFactory();
  const previousToken = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
  try {
    return await factory("chrome", undefined, clientName);
  } catch (error) {
    throw new BrowserAutomationError(
      "Could not connect to Chrome through the Playwright extension.",
      { stage: "playwright-mcp-connect" },
      error,
    );
  } finally {
    if (previousToken === undefined) delete process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
    else process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = previousToken;
  }
}
