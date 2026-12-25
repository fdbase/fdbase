import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { calendarApi } from "@/api/calendar";
import { devstudioApi } from "@/api/devstudio";
import { kbApi } from "@/api/kb";
import { meetingsApi } from "@/api/meetings";
import { settingsApi } from "@/api/settings";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ApiError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { I18nProvider, useI18n } from "@/lib/i18n";
import { subscribeAuthRevoked } from "@/lib/sse-leader";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.localStorage.clear();
});

function SqpkgUploadErrorBoundaryHarness() {
  const { toneLocale, localeReady, t } = useI18n();
  const [errState, setErrState] = useState<{ message: string; diagnostic?: string } | null>(null);

  const handleUpload = async () => {
    try {
      const file = new File(["corrupt-zip"], "pack.sqpkg.zip", { type: "application/zip" });
      await devstudioApi.importSqpkg("sales", file);
    } catch (err) {
      const presented = formatHumanError(err, t);
      setErrState({
        message: presented.message,
        diagnostic: presented.technicalDetail,
      });
    }
  };

  return (
    <div data-testid="upload-harness" data-locale-ready={String(localeReady)}>
      <ToneButton onClick={() => void handleUpload()}>Import Package</ToneButton>
      {errState && (
        <ToneAlert tone="destructive" variant="outline" title={errState.message}>
          {errState.diagnostic && (
            <ToneL2Disclosure locale={toneLocale} copyValue={errState.diagnostic}>
              <pre data-testid="l2-diagnostic">{errState.diagnostic}</pre>
            </ToneL2Disclosure>
          )}
        </ToneAlert>
      )}
    </div>
  );
}

describe("lib/http.ts unified Blob/FormData/Response client (401 revocation + RFC 9457 human error)", () => {
  it("broadcasts auth revocation and injects X-FDBase-Locale on HTTP 401 across Blob, FormData, and Response endpoints", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");
    const observedHeaders: Array<Record<string, string>> = [];
    let revokedCount = 0;
    const unsub = subscribeAuthRevoked(() => {
      revokedCount += 1;
    });

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const hdrs: Record<string, string> = {};
      if (init?.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      } else if (init?.headers && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers)) {
          hdrs[k.toLowerCase()] = v;
        }
      }
      observedHeaders.push(hdrs);
      expect(init?.credentials).toBe("include");
      return new Response(
        JSON.stringify({
          code: "AUTH_UNAUTHORIZED",
          detail: "session token expired",
        }),
        { status: 401, headers: { "Content-Type": "application/problem+json" } },
      );
    }) as typeof fetch;

    const dummyFile = new File(["abc"], "bundle.bin", { type: "application/octet-stream" });
    const dummyBlob = new Blob(["chunk"]);

    const cases: Array<{ name: string; run: () => Promise<unknown> }> = [
      { name: "devstudioApi.exportSqpkg (Blob)", run: () => devstudioApi.exportSqpkg("sales") },
      {
        name: "devstudioApi.importSqpkg (FormData)",
        run: () => devstudioApi.importSqpkg("sales", dummyFile),
      },
      {
        name: "settingsApi.downloadSupportBundle (Blob)",
        run: () => settingsApi.downloadSupportBundle(),
      },
      {
        name: "settingsApi.importOfflineUpdateBundle (FormData)",
        run: () => settingsApi.importOfflineUpdateBundle(dummyFile),
      },
      {
        name: "meetingsApi.transcribeMeetingAudio (FormData)",
        run: () =>
          meetingsApi.transcribeMeetingAudio("sales", {
            title: "Standup",
            file: dummyFile,
            consent_ack: true,
          }),
      },
      {
        name: "kbApi.uploadPart (Response)",
        run: () => kbApi.uploadPart("sales", "up-1", 1, dummyBlob),
      },
      {
        name: "calendarApi.exportCalendarIcsText (Response)",
        run: () => calendarApi.exportCalendarIcsText("cal-1"),
      },
    ];

    try {
      for (const tc of cases) {
        const before = revokedCount;
        await expect(tc.run()).rejects.toMatchObject({
          status: 401,
          code: "AUTH_UNAUTHORIZED",
          detail: "session token expired",
        });
        expect(revokedCount).toBe(before + 1);
      }

      expect(observedHeaders).toHaveLength(cases.length);
      for (const hdrs of observedHeaders) {
        expect(hdrs["x-fdbase-locale"]).toBe("zh-CN");
      }
    } finally {
      unsub();
    }
  });

  it("parses RFC 9457 validationErrors on FormData 422 and renders human-readable L0 error with L2 diagnostic disclosure", async () => {
    window.localStorage.setItem("fdbase-locale", "en");

    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          title: "Unprocessable Entity",
          status: 422,
          code: "INVALID_INPUT",
          detail: "validation failed",
          errors: [{ location: "body.space_slug", message: "expected length >= 2" }],
        }),
        { status: 422, headers: { "Content-Type": "application/problem+json" } },
      );
    }) as typeof fetch;

    // 1. Direct ApiError metadata check
    try {
      await devstudioApi.importSqpkg("sales", new File(["x"], "bad.zip"));
      expect.fail("expected ApiError to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(422);
      expect(apiErr.code).toBe("INVALID_INPUT");
      expect(apiErr.validationErrors).toEqual([
        { location: "body.space_slug", message: "expected length >= 2" },
      ]);
    }

    // 2. Real DOM rendering check: wait for async locale chunk, then verify L0 human error + collapsible L2 diagnostic
    render(
      <I18nProvider>
        <SqpkgUploadErrorBoundaryHarness />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("upload-harness").getAttribute("data-locale-ready")).toBe("true");
    });

    const uploadBtn = screen.getByRole("button", { name: "Import Package" });
    fireEvent.click(uploadBtn);

    const alert = await screen.findByRole("alert");
    // L0 must render localized field guidance, never raw "body.space_slug" or "HTTP 422"
    expect(alert.textContent).toMatch(/must be at least 2 characters/i);
    expect(alert.textContent).not.toContain("body.space_slug");

    // Expanding L2 disclosure reveals technical diagnostic details
    const l2Trigger = screen.getByRole("button", { name: /Technical details/i });
    fireEvent.click(l2Trigger);
    await waitFor(() => {
      const diag = screen.getByTestId("l2-diagnostic");
      expect(diag.textContent).toContain("422");
      expect(diag.textContent).toContain("INVALID_INPUT");
    });
  });
});
