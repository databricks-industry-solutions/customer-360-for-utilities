// Ask the Map's Genie calls (server/geniePlugin.ts): what an answer carries
// back (logic, chart, follow-ups) and starting over when a conversation is gone.
import { afterEach, describe, expect, it, vi } from "vitest";
import { askGenie, genieLogic } from "../../server/geniePlugin";
import { stepLines } from "../../client/src/rail/GenieAnswerParts";

const query = {
  description: "Payment-stressed customers with 2+ complaints.",
  query: "SELECT customer_id FROM dim_customer WHERE payment_stressed_flag",
  query_result_metadata: { row_count: 1883 },
  statement_id: "01f1-stmt",
  thoughts: [
    { thought_type: "THOUGHT_TYPE_DATA_SOURCING", content: "- cat.s.dim_customer\n- cat.s.dim_account" },
    { thought_type: "THOUGHT_TYPE_STEPS", content: "- Find stressed customers.\n- Keep 2+ complaints." },
  ],
};

describe("genieLogic", () => {
  it("keeps the explanation, steps, tables, row count and statement", () => {
    expect(genieLogic(query)).toEqual({
      description: "Payment-stressed customers with 2+ complaints.",
      steps: "- Find stressed customers.\n- Keep 2+ complaints.",
      tables: ["cat.s.dim_customer", "cat.s.dim_account"],
      sql: query.query, rowCount: 1883, truncated: undefined, statementId: "01f1-stmt",
    });
  });
  it("tolerates a query attachment without thoughts", () => {
    expect(genieLogic({ query: "SELECT 1" })).toMatchObject({ sql: "SELECT 1", tables: undefined, steps: undefined });
  });
});

describe("askGenie", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("asks for a chart, starts over when the conversation is gone, and returns the answer's parts", async () => {
    const calls: { url: string; body?: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body as string | undefined });
      if (url.endsWith("/conversations/oldconv/messages")) return new Response("not found", { status: 404 });
      if (url.endsWith("/start-conversation")) return json({ conversation_id: "conv2", message_id: "m1" });
      if (url.endsWith("/messages/m1")) {
        return json({ status: "COMPLETED", attachments: [
          { attachment_id: "q1", query },
          { attachment_id: "s1", suggested_questions: { questions: ["Which feeders?"] } },
          { text: { content: "There are 1,883." } },
          { attachment_id: "v1", viz: { query_attachment_id: "q1" } },
        ] });
      }
      if (url.endsWith("/attachments/q1/query-result")) {
        return json({ statement_response: { manifest: { schema: { columns: [{ name: "customer_id" }] }, total_row_count: 2 },
          result: { data_array: [["11"], ["12"]] } } });
      }
      throw new Error(`unexpected ${url}`);
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await askGenie({ host: "https://h", token: "t", spaceId: "sp", question: "Q", questionIfNew: "[FOCUS] Q", conversationId: "oldconv" });
    expect(JSON.parse(calls[0].body!)).toEqual({ content: "Q", enable_visualization: true });
    expect(JSON.parse(calls[1].body!)).toEqual({ content: "[FOCUS] Q", enable_visualization: true });
    expect(out).toMatchObject({
      conversationId: "conv2", messageId: "m1", restarted: true, customerIds: ["11", "12"],
      vizAttachmentId: "v1", suggestedQuestions: ["Which feeders?"],
      logic: { rowCount: 1883, statementId: "01f1-stmt" },
    });
  });

  it("reports other create-message errors instead of starting over", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("a message is still running", { status: 400 })));
    await expect(askGenie({ host: "https://h", token: "t", spaceId: "sp", question: "Q", conversationId: "conv" }))
      .rejects.toThrow(/create-message 400/);
  });
});

describe("stepLines", () => {
  it("drops list markers but keeps numbers that belong to the step", () => {
    expect(stepLines("- Keep 2+ complaints\n1. 10 largest feeders\n-5% change\n\n* Sort")).toEqual([
      "Keep 2+ complaints", "10 largest feeders", "-5% change", "Sort",
    ]);
  });
});
