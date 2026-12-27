/**
 * ems__Bug ff2a15b7 / d14bb852 — a 2xx whose JSON body breaks mid-read is a
 * transport failure. It used to come back as a successful empty answer.
 */
import { describe, expect, it } from "@jest/globals";
import { RestPushService } from "../../../src/services/RestPushService";

const FAKE_PAT = "ghp_" + "B".repeat(36);

function transportAnswering(status: number) {
  const response = {
    status,
    ok: status < 300,
    statusText: "",
    headers: new Headers(),
    text: async () => {
      throw new Error(`terminated ${FAKE_PAT}`);
    },
  } as unknown as Response;
  return new RestPushService({
    token: FAKE_PAT,
    fetchImpl: (async () => response) as unknown as typeof fetch,
  }).transport();
}

const messageOf = (status: number, method: "GET" | "PATCH" = "GET"): Promise<string> =>
  transportAnswering(status)({ method, url: "https://api.example.test/x" }).then(
    () => "resolved",
    (e: unknown) => (e as Error).message,
  );

describe("RestPushService transport — a body that breaks mid-read", () => {
  it("B1 a 2xx throws the transport-failure shape, redacted", async () => {
    expect(await messageOf(200)).toBe("GitHub request failed: terminated ***REDACTED***");
  });

  it("B2 (control) a non-2xx keeps its HTTP status", async () => {
    expect(await messageOf(502)).toBe(
      "GitHub request GET https://api.example.test/x → HTTP 502: ",
    );
  });

  it("B3 a write that may have landed keeps the empty answer the engine re-checks", async () => {
    expect(await messageOf(200, "PATCH")).toBe("resolved");
  });
});
