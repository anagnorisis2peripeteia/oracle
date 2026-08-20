import { readFileSync } from "node:fs";
import path from "node:path";
import type { Browser, Page } from "playwright-core";
import type { BrowserModelSelectionEvidence } from "../sessionStore.js";
import { BrowserAutomationError } from "../oracle/errors.js";
import { getOracleHomeDir } from "../oracleHome.js";
import {
  captureAssistantMarkdown,
  clearPromptComposer,
  ensureChatMode,
  ensureLoggedIn,
  ensureModelSelection,
  ensureNotBlocked,
  ensurePromptReady,
  submitPrompt,
  waitForAssistantResponseByPolling,
  waitForAttachmentCompletion,
} from "./pageActions.js";
import { ensureThinkingTime } from "./actions/thinkingTime.js";
import { buildConversationTurnCountExpression } from "./conversationTurns.js";
import { DEFAULT_MODEL_STRATEGY } from "./constants.js";
import { connectPlaywrightExtension } from "./playwrightExtension.js";
import { estimateTokenCount } from "./utils.js";
import type {
  BrowserAttachment,
  BrowserLogger,
  BrowserRunOptions,
  BrowserRunResult,
  BrowserTransport,
  ChromeClient,
  ResolvedBrowserConfig,
} from "./types.js";

export function resolveRequestedBrowserTransport(
  requested: BrowserTransport,
  env: NodeJS.ProcessEnv = process.env,
  tokenFile: string | null = resolvePlaywrightTokenFile(env),
): "cdp" | "playwright-mcp" {
  if (requested === "cdp") return "cdp";
  const token = resolvePlaywrightExtensionToken(env, tokenFile);
  if (requested === "playwright-mcp") {
    if (!token) {
      throw new BrowserAutomationError(
        "Playwright MCP browser transport requires PLAYWRIGHT_MCP_EXTENSION_TOKEN or ~/.oracle/playwright-extension-token.",
        { stage: "playwright-mcp-config" },
      );
    }
    return "playwright-mcp";
  }
  return token ? "playwright-mcp" : "cdp";
}

function resolvePlaywrightTokenFile(env: NodeJS.ProcessEnv): string {
  return (
    env.ORACLE_PLAYWRIGHT_MCP_TOKEN_FILE?.trim() ||
    path.join(getOracleHomeDir(), "playwright-extension-token")
  );
}

export function resolvePlaywrightExtensionToken(
  env: NodeJS.ProcessEnv = process.env,
  tokenFile: string | null = resolvePlaywrightTokenFile(env),
): string | undefined {
  const environmentToken = env.PLAYWRIGHT_MCP_EXTENSION_TOKEN?.trim();
  if (environmentToken) return environmentToken;
  if (!tokenFile) return undefined;
  try {
    return readFileSync(tokenFile, "utf8").trim() || undefined;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return undefined;
    throw new BrowserAutomationError(
      `Could not read the Playwright extension token file: ${tokenFile}`,
      { stage: "playwright-mcp-config" },
      error,
    );
  }
}

function redactPlaywrightMessage(value: string): string {
  return value
    .replace(/([?&]token=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(PLAYWRIGHT_MCP_EXTENSION_TOKEN=)[A-Za-z0-9_-]+/g, "$1[redacted]");
}

class PlaywrightMcpPage {
  constructor(private readonly page: Page) {}

  async evaluate(expression: string): Promise<unknown> {
    return this.page.evaluate(expression);
  }

  async currentUrl(): Promise<string | undefined> {
    return this.page.url();
  }

  runtime(): ChromeClient["Runtime"] {
    const evaluate = async (params: { expression: string }) => {
      const value = await this.evaluate(params.expression);
      const type = value === null ? "object" : typeof value;
      return { result: { type, value } };
    };
    return {
      evaluate,
      terminateExecution: async () => ({}),
    } as unknown as ChromeClient["Runtime"];
  }

  input(): ChromeClient["Input"] {
    const insertText = async ({ text }: { text: string }) => {
      await this.page.keyboard.insertText(text);
      return {};
    };
    const dispatchKeyEvent = async (event: { type: string; key?: string; text?: string }) => {
      const key = event.key || event.text || "";
      if (event.type === "keyUp") {
        await this.page.keyboard.up(key);
      } else if (event.type === "char" && event.text) {
        await insertText({ text: event.text });
      } else {
        await this.page.keyboard.down(key);
      }
      return {};
    };
    const dispatchMouseEvent = async (event: {
      type: string;
      x: number;
      y: number;
      button?: string;
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
    }) => {
      const button = event.button === "middle" || event.button === "right" ? event.button : "left";
      await this.page.mouse.move(event.x, event.y);
      if (event.type === "mousePressed") {
        await this.page.mouse.down({ button, clickCount: event.clickCount ?? 1 });
      } else if (event.type === "mouseReleased") {
        await this.page.mouse.up({ button, clickCount: event.clickCount ?? 1 });
      } else if (event.type === "mouseWheel") {
        await this.page.mouse.wheel(event.deltaX ?? 0, event.deltaY ?? 0);
      }
      return {};
    };
    return { insertText, dispatchKeyEvent, dispatchMouseEvent } as unknown as ChromeClient["Input"];
  }

  async uploadAttachments(attachments: BrowserAttachment[]): Promise<void> {
    if (attachments.length === 0) return;
    const paths = attachments.map((attachment) => path.resolve(attachment.path));
    const input = this.page.locator('form input[type="file"], input[type="file"]').first();
    if ((await input.count()) === 0) {
      throw new BrowserAutomationError(
        "Playwright MCP could not find ChatGPT's file input for the Oracle attachments.",
        { stage: "playwright-mcp-attachments" },
      );
    }
    await input.setInputFiles(paths);
  }
}

function skippedModelEvidence(
  config: ResolvedBrowserConfig,
): BrowserModelSelectionEvidence | undefined {
  if (!config.desiredModel) return undefined;
  return {
    requestedModel: config.desiredModel,
    resolvedLabel: null,
    strategy: config.modelStrategy,
    status: "skipped",
    verified: false,
    source: "config",
    capturedAt: new Date().toISOString(),
  };
}

async function conversationTurnCount(runtime: ChromeClient["Runtime"]): Promise<number> {
  const response = await runtime.evaluate({
    expression: buildConversationTurnCountExpression(),
    returnByValue: true,
  });
  const value = response.result?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function runConversationTurn(args: {
  prompt: string;
  attachments: BrowserAttachment[];
  page: PlaywrightMcpPage;
  runtime: ChromeClient["Runtime"];
  input: ChromeClient["Input"];
  config: ResolvedBrowserConfig;
  logger: BrowserLogger;
  onSubmitted: () => Promise<void>;
}): Promise<{ text: string; markdown: string; html?: string }> {
  const { prompt, attachments, page, runtime, input, config, logger, onSubmitted } = args;
  await clearPromptComposer(runtime, logger);
  await ensurePromptReady(runtime, config.inputTimeoutMs, logger);
  await page.uploadAttachments(attachments);
  const attachmentNames = attachments.map((attachment) => path.basename(attachment.path));
  if (attachmentNames.length > 0) {
    await waitForAttachmentCompletion(runtime, config.attachmentTimeoutMs, attachmentNames, logger);
  }
  const baselineTurns = await conversationTurnCount(runtime);
  const committedTurns = await submitPrompt(
    {
      runtime,
      input,
      attachmentNames,
      baselineTurns,
      inputTimeoutMs: config.inputTimeoutMs,
      attachmentTimeoutMs: config.attachmentTimeoutMs,
      onPromptSubmitted: onSubmitted,
    },
    prompt,
    logger,
  );
  const responseBaseline =
    typeof committedTurns === "number" && committedTurns > baselineTurns
      ? Math.max(0, committedTurns - 1)
      : baselineTurns;
  const answer = await waitForPlaywrightAssistantResponse(
    runtime,
    config.timeoutMs,
    logger,
    responseBaseline,
  );
  const copiedMarkdown = await captureAssistantMarkdown(runtime, answer.meta, logger).catch(
    () => null,
  );
  return {
    text: answer.text,
    markdown: copiedMarkdown?.trim() || answer.text,
    html: answer.html,
  };
}

export async function waitForPlaywrightAssistantResponse(
  runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  logger: BrowserLogger,
  minTurnIndex?: number,
) {
  return waitForAssistantResponseByPolling(runtime, timeoutMs, logger, minTurnIndex);
}

export async function runPlaywrightMcpBrowserMode(
  promptText: string,
  attachments: BrowserAttachment[],
  config: ResolvedBrowserConfig,
  logger: BrowserLogger,
  options: BrowserRunOptions,
): Promise<BrowserRunResult> {
  if (config.researchMode === "deep") {
    throw new BrowserAutomationError(
      "Playwright MCP transport does not support Deep Research yet. Use --browser-transport cdp for this run.",
      { stage: "playwright-mcp-unsupported" },
    );
  }
  if (options.generateImagePath) {
    throw new BrowserAutomationError(
      "Playwright MCP transport does not support image generation yet. Use --browser-transport cdp for this run.",
      { stage: "playwright-mcp-unsupported" },
    );
  }
  const token = resolvePlaywrightExtensionToken();
  if (!token) {
    throw new BrowserAutomationError(
      "Playwright MCP browser transport requires PLAYWRIGHT_MCP_EXTENSION_TOKEN or ~/.oracle/playwright-extension-token.",
      { stage: "playwright-mcp-config" },
    );
  }

  const startedAt = Date.now();
  let browser: Browser | undefined;
  let browserPage: Page | undefined;
  let openedTab = false;
  let completed = false;
  let promptSubmitted = false;
  let lastUrl: string | undefined;
  let modelSelection: BrowserModelSelectionEvidence | undefined;

  try {
    logger("[browser] Connecting through the Playwright extension");
    browser = await connectPlaywrightExtension(token, "oracle-playwright-mcp");
    const context = browser.contexts()[0];
    if (!context) {
      throw new BrowserAutomationError("The Playwright extension returned no browser context.", {
        stage: "playwright-mcp-connect",
      });
    }
    const initialUrl = config.resumeConversationUrl || config.url;
    browserPage = await context.newPage();
    await browserPage.goto(initialUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    openedTab = true;
    const page = new PlaywrightMcpPage(browserPage);
    const runtime = page.runtime();
    const input = page.input();
    await ensureNotBlocked(runtime, false, logger);
    await ensureLoggedIn(runtime, logger);
    await ensurePromptReady(runtime, config.inputTimeoutMs, logger);
    await ensureChatMode(runtime, input, config.inputTimeoutMs, logger);

    const modelStrategy = config.modelStrategy ?? DEFAULT_MODEL_STRATEGY;
    if (config.resumeConversationUrl || modelStrategy === "ignore") {
      modelSelection = skippedModelEvidence(config);
    } else if (config.desiredModel) {
      modelSelection = await ensureModelSelection(
        runtime,
        config.desiredModel,
        logger,
        modelStrategy,
      );
      await ensurePromptReady(runtime, config.inputTimeoutMs, logger);
    }
    if (config.thinkingTime) {
      const thinkingModel = modelStrategy === "select" ? config.desiredModel : null;
      await ensureThinkingTime(runtime, config.thinkingTime, logger, thinkingModel);
    }

    lastUrl = await page.currentUrl();
    await options.runtimeHintCb?.(
      {
        browserTransport: "playwright-mcp",
        tabUrl: lastUrl,
        promptSubmitted,
        controllerPid: process.pid,
      },
      modelSelection,
    );
    const markSubmitted = async () => {
      promptSubmitted = true;
      lastUrl = await page.currentUrl();
      await options.runtimeHintCb?.(
        {
          browserTransport: "playwright-mcp",
          tabUrl: lastUrl,
          promptSubmitted,
          controllerPid: process.pid,
        },
        modelSelection,
      );
    };

    const turns: Array<{ label: string; text: string; markdown: string; html?: string }> = [];
    turns.push({
      label: "Initial response",
      ...(await runConversationTurn({
        prompt: promptText,
        attachments,
        page,
        runtime,
        input,
        config,
        logger,
        onSubmitted: markSubmitted,
      })),
    });
    const followUps = options.followUpPrompts ?? [];
    for (let index = 0; index < followUps.length; index += 1) {
      logger(`[browser] Sending follow-up ${index + 1}/${followUps.length}`);
      turns.push({
        label: `Follow-up ${index + 1}`,
        ...(await runConversationTurn({
          prompt: followUps[index] as string,
          attachments: [],
          page,
          runtime,
          input,
          config,
          logger,
          onSubmitted: markSubmitted,
        })),
      });
    }

    lastUrl = await page.currentUrl();
    completed = true;
    const answerText =
      turns.length === 1
        ? (turns[0]?.text ?? "")
        : turns.map((turn) => `## ${turn.label}\n\n${turn.text}`).join("\n\n");
    const answerMarkdown =
      turns.length === 1
        ? (turns[0]?.markdown ?? answerText)
        : turns.map((turn) => `## ${turn.label}\n\n${turn.markdown}`).join("\n\n");
    const answerHtml = turns.length === 1 ? turns[0]?.html : undefined;
    return {
      answerText,
      answerMarkdown,
      answerHtml,
      archive: {
        mode: config.archiveConversations,
        attempted: false,
        archived: false,
        reason: "Playwright MCP transport leaves ChatGPT history unchanged.",
      },
      modelSelection,
      tookMs: Date.now() - startedAt,
      answerTokens: estimateTokenCount(answerMarkdown),
      answerChars: answerText.length,
      browserTransport: "playwright-mcp",
      tabUrl: lastUrl,
      conversationId: lastUrl?.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1],
      promptSubmitted,
      controllerPid: process.pid,
    };
  } catch (error) {
    if (error instanceof BrowserAutomationError) throw error;
    const message = redactPlaywrightMessage(error instanceof Error ? error.message : String(error));
    throw new BrowserAutomationError(
      `Playwright MCP browser run failed: ${message}`,
      {
        stage: "playwright-mcp",
        runtime: {
          browserTransport: "playwright-mcp",
          tabUrl: lastUrl,
          promptSubmitted,
          controllerPid: process.pid,
        },
      },
      error,
    );
  } finally {
    if (openedTab && completed && !config.keepBrowser && browserPage) {
      await browserPage.close().catch(() => undefined);
    }
    await browser?.close().catch(() => undefined);
  }
}
