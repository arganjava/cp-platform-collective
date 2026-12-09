import { describe, expect, it, vi, afterEach } from "vitest";
import {
  GOOGLE_UNAVAILABLE_USER_MESSAGE,
  GoogleWorkspaceUnavailableError,
  googleApiFetch,
  isAccessTokenValidUtc,
} from "../google-workspace.js";

describe("Google Workspace UTC Token Check & Zero Technical Error Disclosure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates access_token_expire strictly against current UTC epoch", () => {
    const now = Date.parse("2026-12-09T10:00:00Z");

    expect(isAccessTokenValidUtc("ya29.valid", "2026-12-09T10:30:00Z", now)).toBe(true);
    expect(isAccessTokenValidUtc("ya29.expired", "2026-12-09T09:59:59Z", now)).toBe(false);
    expect(isAccessTokenValidUtc(null, "2026-12-09T10:30:00Z", now)).toBe(false);
    expect(isAccessTokenValidUtc("ya29.valid", null, now)).toBe(false);
  });

  it("never exposes invalid_client, OAuth endpoints, or HTTP error details on failure", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "invalid_client",
          error_description: "The OAuth client secret does not match Google Cloud Console",
        }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      )
    );

    let caught: unknown;
    try {
      await googleApiFetch("ya29.fake", "https://sheets.googleapis.com/v4/spreadsheets");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GoogleWorkspaceUnavailableError);
    const message = (caught as Error).message;
    expect(message).toBe(GOOGLE_UNAVAILABLE_USER_MESSAGE);
    expect(message).not.toContain("invalid_client");
    expect(message).not.toContain("OAuth");
    expect(message).not.toContain("401");
    expect(message.toLowerCase()).toContain("administrator");
  });
});
