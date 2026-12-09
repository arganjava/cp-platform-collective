import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_UNAVAILABLE_USER_MESSAGE,
  GoogleWorkspaceUnavailableError,
  formatSgtOffsetDatetime,
  googleApiFetch,
  isAccessTokenValidUtc,
} from "./google-workspace";

describe("Google Workspace UTC validation & error sanitization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates access_token_expire strictly as UTC timestamps", () => {
    const nowMs = Date.parse("2026-12-09T10:00:00Z");

    expect(isAccessTokenValidUtc("ya29.valid", "2026-12-09T10:30:00Z", nowMs)).toBe(true);
    expect(isAccessTokenValidUtc("ya29.expired", "2026-12-09T09:59:59Z", nowMs)).toBe(false);
    expect(isAccessTokenValidUtc("", "2026-12-09T10:30:00Z", nowMs)).toBe(false);
    expect(isAccessTokenValidUtc("ya29.valid", null, nowMs)).toBe(false);
    expect(isAccessTokenValidUtc("ya29.valid", "not-a-timestamp", nowMs)).toBe(false);
  });

  it("sanitizes Google OAuth/API errors so technical details are never exposed to users", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "invalid_client",
          error_description: "The OAuth client was not found.",
        }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      )
    );

    let caughtError: unknown;
    try {
      await googleApiFetch("ya29.test", "https://www.googleapis.com/drive/v3/files");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(GoogleWorkspaceUnavailableError);
    const msg = (caughtError as Error).message;
    expect(msg).toBe(GOOGLE_UNAVAILABLE_USER_MESSAGE);
    expect(msg.toLowerCase()).toContain("contact your administrator");
    expect(msg.toLowerCase()).not.toContain("invalid_client");
    expect(msg.toLowerCase()).not.toContain("oauth");
    expect(msg.toLowerCase()).not.toContain("401");
    expect(msg.toLowerCase()).not.toContain("token");
  });

  it("formats SGT (+08:00) datetimes cleanly", () => {
    expect(formatSgtOffsetDatetime("2026-12-10", "09:30")).toBe("2026-12-10T09:30:00+08:00");
    expect(formatSgtOffsetDatetime("2026-12-10", "14:15:30")).toBe("2026-12-10T14:15:30+08:00");
  });
});
