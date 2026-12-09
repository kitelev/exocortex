/**
 * req de7e45bc (RFC abf58840 Ф5) п. 3, 5 — the plugin's GitLab transport over
 * Obsidian `requestUrl`: its own headers, bound to the origin of its API base,
 * the `GitLab request …` error contract, the token masked by value and family.
 */

jest.mock("obsidian", () => ({
  requestUrl: jest.fn(),
}));

import { requestUrl } from "obsidian";
import { gitLabRequestUrlTransport } from "../../../src/infrastructure/adapters/GitLabRequestUrlTransport";

const requestUrlMock = requestUrl as unknown as jest.Mock;
const R = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";
const BASE = "https://gitlab.example.org/api/v4";
/** A token of an administrator-chosen prefix: only masking BY VALUE can catch it. */
const TOKEN = "corp-abcdefghij0123456789";

function reply(
  status: number,
  body: string | Uint8Array = "",
  headers: Record<string, string> = {},
): Record<string, unknown> {
  const bytes = typeof body === "string" ? new Uint8Array(Buffer.from(body, "utf-8")) : body;
  return {
    status,
    headers,
    arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    get text(): string {
      return Buffer.from(bytes).toString("utf-8");
    },
    get json(): unknown {
      return JSON.parse(Buffer.from(bytes).toString("utf-8"));
    },
  };
}

beforeEach(() => {
  requestUrlMock.mockReset();
});

describe("gitLabRequestUrlTransport (req de7e45bc п. 3, 5)", () => {
  it(`T1 ${R} sends Accept: application/json, no GitHub header, the token as Bearer — a caller cannot override it`, async () => {
    requestUrlMock.mockResolvedValue(reply(200, '{"id":1}'));
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN });
    await t({
      method: "GET",
      url: `${BASE}/projects/1`,
      headers: { Authorization: "Bearer stolen", "PRIVATE-TOKEN": "x", accept: "text/html", "X-Keep": "1" },
    });
    const sent = requestUrlMock.mock.calls[0][0] as { headers: Record<string, string>; throw: boolean };
    expect(sent.headers).toEqual({
      "X-Keep": "1",
      Accept: "application/json",
      "User-Agent": "exocortex-plugin",
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(sent.throw).toBe(false);
  });

  it(`T2 ${R} a request for another origin is refused before requestUrl — the token never leaves its host`, async () => {
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN });
    for (const url of [
      "https://api.github.com/repos/o/r/git/ref/heads/main",
      "http://gitlab.example.org/api/v4/projects/1",
      "https://gitlab.example.org:8443/api/v4/projects/1",
      "https://evil.test/?u=https://gitlab.example.org/api/v4",
      // Parsers disagree on user info and backslashes — the text must start with the origin.
      "https://user@gitlab.example.org/api/v4/projects/1",
      "https://gitlab.example.org\\@evil.test/api/v4/projects/1",
      // Host-suffix look-alikes.
      "https://evilgitlab.example.org/api/v4/projects/1",
      "https://x.gitlab.example.org/api/v4/projects/1",
      "https://gitlab.example.org.evil.test/api/v4/projects/1",
    ]) {
      await expect(t({ method: "GET", url })).rejects.toThrow(
        `refused — not on https://gitlab.example.org; no request was made`,
      );
    }
    expect(requestUrlMock).not.toHaveBeenCalled();
    // The refusal text masks a token carried in the refused URL.
    const msg = ((await t({ method: "GET", url: `https://evil.test/x?private_token=${TOKEN}` }).catch((e: Error) => e)) as Error)
      .message;
    expect(msg).not.toContain(TOKEN);
  });

  it(`T3 ${R} a non-2xx answer throws the GitLab error contract; only the BODY is shortened`, async () => {
    const longPath = `${BASE}/projects/1/repository/files/${"%D0%BA".repeat(200)}`;
    requestUrlMock.mockResolvedValue(reply(404, `{"message":"${"x".repeat(2000)}"}`));
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN });
    const err = await t({ method: "HEAD", url: longPath }).catch((e: Error) => e);
    expect((err as Error).message.startsWith(`GitLab request HEAD ${longPath} → HTTP 404: {"message":"`)).toBe(true);
    expect((err as Error).message.endsWith("...")).toBe(true);
  });

  it(`T4 ${R} rate-limit fields ride the error as own properties, the message unchanged`, async () => {
    requestUrlMock.mockResolvedValue(reply(429, "slow down", { "Retry-After": "7" }));
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN });
    const err = (await t({ method: "GET", url: `${BASE}/projects/1` }).catch((e: Error) => e)) as Error & {
      retryAfterMs?: number;
    };
    expect(err.message).toBe(`GitLab request GET ${BASE}/projects/1 → HTTP 429: slow down`);
    expect(err.retryAfterMs).toBe(7000);
  });

  it(`T5 ${R} the configured token value and the GitLab families are masked in error text`, async () => {
    const leak = `bad token ${TOKEN} and glpat-${"a".repeat(20)}`;
    requestUrlMock.mockResolvedValue(reply(401, leak));
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN });
    const msg = ((await t({ method: "GET", url: `${BASE}/projects/1` }).catch((e: Error) => e)) as Error).message;
    expect(msg).not.toContain(TOKEN);
    expect(msg).not.toContain("glpat-aaaa");
    expect(msg).toContain("***REDACTED***");

    // T5b — a token crossing the 512-character cut is masked BEFORE the cut:
    // no prefix of it (8+ characters) survives in the message.
    requestUrlMock.mockResolvedValue(reply(401, "x".repeat(500) + TOKEN));
    const cut = ((await t({ method: "GET", url: `${BASE}/projects/1` }).catch((e: Error) => e)) as Error).message;
    expect(cut).not.toContain(TOKEN.slice(0, 8));

    requestUrlMock.mockRejectedValue(new Error(`socket closed for ${TOKEN}`));
    const msg2 = ((await t({ method: "GET", url: `${BASE}/projects/1` }).catch((e: Error) => e)) as Error).message;
    expect(msg2).toBe("GitLab request failed: socket closed for ***REDACTED***");
  });

  it(`T6 ${R} HEAD reads no body, bytes come raw from arrayBuffer, an opted-in 304 is a success`, async () => {
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN });
    requestUrlMock.mockResolvedValue(reply(200, "", { "X-Gitlab-Blob-Id": "abc" }));
    const head = await t({ method: "HEAD", url: `${BASE}/projects/1/repository/files/a.md?ref=x` });
    expect(head.status).toBe(200);
    expect(head.headers?.("x-gitlab-blob-id")).toBe("abc");
    expect(head.text).toBeUndefined();

    const raw = new Uint8Array([0xff, 0x00, 0x80, 0x41]);
    requestUrlMock.mockResolvedValue(reply(200, raw));
    const bytes = await t({ method: "GET", url: `${BASE}/projects/1/repository/blobs/s/raw`, responseType: "bytes" });
    expect([...(bytes.bytes ?? [])]).toEqual([0xff, 0x00, 0x80, 0x41]);
    expect((requestUrlMock.mock.calls[1][0] as Record<string, unknown>).responseType).toBeUndefined();

    requestUrlMock.mockResolvedValue(reply(304));
    const nm = await t({ method: "GET", url: `${BASE}/projects/1`, acceptNotModified: true });
    expect(nm.status).toBe(304);
    // Without the opt-in, 304 is an HTTP failure like any non-2xx answer.
    await expect(t({ method: "GET", url: `${BASE}/projects/1` })).rejects.toThrow("→ HTTP 304");
  });

  it(`T7 ${R} a JSON answer is parsed; a non-JSON 2xx body is text with json undefined (no throw)`, async () => {
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN });
    requestUrlMock.mockResolvedValue(reply(200, '{"version":"18.6.0"}'));
    expect((await t({ method: "GET", url: `${BASE}/version` })).json).toEqual({ version: "18.6.0" });
    requestUrlMock.mockResolvedValue(reply(200, "plain"));
    const r = await t({ method: "GET", url: `${BASE}/version` });
    expect(r.text).toBe("plain");
    expect(r.json).toBeUndefined();
  });

  it(`T8 ${R} body and content type reach requestUrl; an empty token sends no Authorization`, async () => {
    requestUrlMock.mockResolvedValue(reply(201, '{"id":"c"}'));
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: "" });
    await t({
      method: "POST",
      url: `${BASE}/projects/1/repository/commits`,
      body: '{"a":1}',
      contentType: "application/json",
      headers: { Authorization: "Bearer stolen", "Private-Token": "stolen" },
    });
    const sent = requestUrlMock.mock.calls[0][0] as Record<string, unknown> & { headers: Record<string, string> };
    expect(sent.body).toBe('{"a":1}');
    expect(sent.contentType).toBe("application/json");
    expect(Object.keys(sent.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(Object.keys(sent.headers).map((k) => k.toLowerCase())).not.toContain("private-token");
  });

  it(`T9 ${R} an API base that is not https is refused at construction`, () => {
    expect(() => gitLabRequestUrlTransport({ apiBase: "http://gitlab.example.org/api/v4", token: TOKEN })).toThrow(
      "is not https — no request is made",
    );
    expect(() => gitLabRequestUrlTransport({ apiBase: "not a url", token: TOKEN })).toThrow("is not a URL");
  });

  it(`T10 ${R} a stalled requestUrl rejects after the deadline with the GitLab wording`, async () => {
    requestUrlMock.mockReturnValue(new Promise(() => undefined));
    const t = gitLabRequestUrlTransport({ apiBase: BASE, token: TOKEN, requestTimeoutMs: 20 });
    await expect(t({ method: "GET", url: `${BASE}/version` })).rejects.toThrow(
      `GitLab request failed: GitLab request GET ${BASE}/version timed out after 20ms`,
    );
  });
});
