import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  resolvePlaywrightExtensionToken,
  resolveRequestedBrowserTransport,
  waitForPlaywrightAssistantResponse,
} from "../../src/browser/playwrightMcp.js";
import { exposePlaywrightExtensionFactory } from "../../src/browser/playwrightExtension.js";
import type { ChromeClient } from "../../src/browser/types.js";

describe("Playwright MCP browser transport", () => {
  test("auto-selects Playwright MCP when the extension token exists", () => {
    expect(
      resolveRequestedBrowserTransport(
        "auto",
        {
          PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token",
        },
        null,
      ),
    ).toBe("playwright-mcp");
  });

  test("keeps CDP as the auto fallback", () => {
    expect(resolveRequestedBrowserTransport("auto", {}, null)).toBe("cdp");
    expect(
      resolveRequestedBrowserTransport(
        "cdp",
        {
          PLAYWRIGHT_MCP_EXTENSION_TOKEN: "test-token",
        },
        null,
      ),
    ).toBe("cdp");
  });

  test("requires a token for an explicit Playwright MCP request", () => {
    expect(() => resolveRequestedBrowserTransport("playwright-mcp", {}, null)).toThrow(
      /PLAYWRIGHT_MCP_EXTENSION_TOKEN/,
    );
  });

  test("reads the extension token from an Oracle-owned token file", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "oracle-playwright-token-"));
    const tokenFile = path.join(directory, "token");
    try {
      writeFileSync(tokenFile, " file-token\n", { mode: 0o600 });
      expect(resolvePlaywrightExtensionToken({}, tokenFile)).toBe("file-token");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("exposes the pinned Playwright extension relay", () => {
    expect(
      exposePlaywrightExtensionFactory("async function createExtensionBrowser() {}"),
    ).toContain("module.exports.__oracleCreateExtensionBrowser = createExtensionBrowser");
  });

  test("fails closed when the pinned relay shape changes", () => {
    expect(() => exposePlaywrightExtensionFactory("module.exports = {}")).toThrow(
      /expected extension relay/i,
    );
  });

  test("captures a fast answer without waiting for a serialized observer timeout", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const answer = {
        text: "ORACLE_PLAYWRIGHT_OK.",
        messageId: "message-id",
        turnId: "turn-id",
      };
      let queue = Promise.resolve<unknown>(undefined);
      const evaluate = vi.fn((params: { expression?: string; awaitPromise?: boolean }) => {
        const result = queue.then(async () => {
          if (params.awaitPromise) {
            await new Promise((resolve) => setTimeout(resolve, 30_000));
            return { result: { value: answer } };
          }
          const expression = String(params.expression ?? "");
          if (expression.includes("extractAssistantTurn")) {
            return {
              result: { value: Date.now() - startedAt >= 800 ? answer : null },
            };
          }
          if (expression.includes("Find the LAST assistant turn")) {
            return { result: { value: true } };
          }
          return { result: { value: false } };
        });
        queue = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      });
      const runtime = { evaluate } as unknown as ChromeClient["Runtime"];
      let settled = false;
      const logger = vi.fn<(message: string) => void>();
      const capture = waitForPlaywrightAssistantResponse(runtime, 30_000, logger).then((value) => {
        settled = true;
        return value;
      });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(settled).toBe(true);
      await expect(capture).resolves.toMatchObject({ text: answer.text });
    } finally {
      vi.useRealTimers();
    }
  });
});
