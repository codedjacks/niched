import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  questions: [] as Record<string, unknown>[],
  round: null as Record<string, unknown> | null,
  output: vi.fn(),
}));
vi.mock("@ai-sdk/openai", () => ({ createOpenAI: () => ({ responses: () => "test-model" }) }));
vi.mock("ai", () => ({
  streamText: () => ({ output: Promise.resolve({ questions: state.output() }) }),
  Output: { object: () => ({}) },
  NoObjectGeneratedError: class extends Error {},
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      let values: Record<string, unknown> | Record<string, unknown>[] | undefined;
      let operation = "read";
      const filters: Record<string, unknown> = {};
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { filters[key] = value; return query; },
        lt: () => query,
        order: () => query,
        limit: () => query,
        range: () => query,
        maybeSingle: () => query,
        insert: (value: typeof values) => { operation = "insert"; values = value; return query; },
        update: (value: typeof values) => { operation = "update"; values = value; return query; },
        then: (resolve: (value: { data: unknown; error: null }) => unknown) => {
          if (table === "ai_questions") {
            if (operation === "insert" && Array.isArray(values)) state.questions.push(...values);
            const data = state.questions.filter((q) => Object.entries(filters).every(([k, v]) => q[k] === v));
            return Promise.resolve(resolve({ data, error: null }));
          }
          if (operation === "insert" && values && !Array.isArray(values)) state.round = values;
          if (operation === "update" && values && !Array.isArray(values)) state.round = { ...state.round, ...values };
          return Promise.resolve(resolve({ data: operation === "update" ? [{ day: "2026-12-11" }] : state.round, error: null }));
        },
      };
      return query;
    },
  },
}));

import { getOrCreateAiDaily } from "./ai-daily.server";
const prompts = [
  "Name an NBA player selected in the second draft round",
  "Name an NFL franchise with a retired jersey number",
  "Name an MLB hitter with a batting triple crown",
  "Name a tennis doubles champion at Wimbledon",
  "Name a golf course hosting the Ryder Cup",
  "Name an NHL goalkeeper winning the Vezina Trophy",
  "Name an Olympic host city in Asia",
];
function candidate(prompt: string) {
  return { prompt, category: "Sports", answers: Array.from({ length: 20 }, (_, i) => ({ name: `Athlete ${i}`, aliases: [], tier: "notebook" })) };
}
beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-only");
  vi.stubEnv("OPENAI_API_KEY", "test-only");
  state.questions = [];
  state.round = null;
  state.output.mockReset();
});
describe("daily partial-round recovery", () => {
  it("keeps six accepted questions, fills the seventh on the next invocation, and serves the same seven thereafter", async () => {
    let index = 0;
    state.output.mockImplementation(() => {
      const prompt = prompts[index++];
      return prompt && index <= 6 ? [candidate(prompt)] : [];
    });
    expect(await getOrCreateAiDaily("2026-12-11")).toEqual({ status: "generating" });
    expect(state.questions).toHaveLength(6);
    const originalIds = state.questions.map((q) => q["id"]);
    const seventh = prompts[6];
    if (!seventh) throw new Error("Missing test prompt");
    state.output.mockReturnValue([candidate(seventh)]);
    const ready = await getOrCreateAiDaily("2026-12-11");
    expect(ready.status).toBe("ready");
    expect(state.questions).toHaveLength(7);
    expect(state.questions.slice(0, 6).map((q) => q["id"])).toEqual(originalIds);
    expect(state.questions.map((q) => q["position"])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    state.output.mockClear();
    expect(await getOrCreateAiDaily("2026-12-11")).toEqual(ready);
    expect(state.output).not.toHaveBeenCalled();
  });
  it("does not fill a missing position by recycling a previously saved prompt", async () => {
    const prompt = prompts[0];
    if (!prompt) throw new Error("Missing test prompt");
    state.questions = [{ ...candidate(prompt), id: "ai-2026-12-11-0", day: "2026-12-11", track: "main", position: 0, prompt_key: prompt.toLowerCase() }];
    state.output.mockReturnValue([candidate(prompt)]);
    expect(await getOrCreateAiDaily("2026-12-11")).toEqual({ status: "generating" });
    expect(state.questions).toHaveLength(1);
  });
});