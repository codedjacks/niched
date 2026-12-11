import { createOpenAI } from "@ai-sdk/openai";
import { streamText, Output, NoObjectGeneratedError } from "ai";
import { z } from "zod";
import { ALL_QUESTIONS } from "./questions";
import { normalize, TIER_ORDER } from "./scoring";
import type { TierId } from "./types";
import { SPORTS_DAILY_FROM, isRepeatPrompt, toQuestion, type WireQuestion } from "./ai-daily";
import { CHALLENGES, type ChallengeId } from "./challenges";
import { createLovableAiGatewayRunIdFetch } from "./ai-gateway-run-id.server";

/** "main" = Daily Challenge; otherwise a topic challenge with its own daily AI round. */
export type Track = "main" | ChallengeId;

const CATEGORIES = [...new Set(ALL_QUESTIONS.map((q) => q.category))];

const schema = z.object({
  questions: z.array(z.object({
    category: z.string(),
    prompt: z.string(),
    answers: z.array(z.object({
      name: z.string(),
      aliases: z.array(z.string()),
      tier: z.enum(TIER_ORDER as [TierId, ...TierId[]]),
    })),
  })),
});

async function admin() {
  return (await import("@/integrations/supabase/client.server")).supabaseAdmin;
}

export type DailyStatus = { status: "ready"; questions: WireQuestion[] } | { status: "generating" } | { status: "failed"; error: string };

async function loadSaved(day: string, track: Track = "main"): Promise<WireQuestion[]> {
  const db = await admin();
  const { data, error } = await db.from("ai_questions").select("id, category, prompt, answers").eq("day", day).eq("track", track).order("position").limit(7);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({ id: r.id, category: r.category, prompt: r.prompt, answers: r.answers as unknown as WireQuestion["answers"] }));
}

async function loadReady(day: string, track: Track = "main"): Promise<WireQuestion[] | null> {
  const saved = await loadSaved(day, track);
  return saved.length === 7 ? saved : null;
}

/** Self-hosted copies (e.g. Cloudflare) lack the database admin key; they read rounds from the Lovable-hosted game instead. */
const UPSTREAM = () => process.env["NICHED_UPSTREAM_URL"] || "https://niched.lovable.app";
const selfHosted = () => !process.env["SUPABASE_SERVICE_ROLE_KEY"];
async function upstream(day: string, track: Track): Promise<DailyStatus> {
  try {
    const r = await fetch(`${UPSTREAM()}/api/public/daily-round?day=${encodeURIComponent(day)}&track=${encodeURIComponent(track)}`);
    if (!r.ok) return { status: "failed", error: "Couldn't load today's questions" };
    return (await r.json()) as DailyStatus;
  } catch { return { status: "failed", error: "Couldn't load today's questions" }; }
}

export async function loadAiQuestion(id: string) {
  if (selfHosted()) {
    const m = /^ai-(?:(sports|entertainment|history)-)?(\d{4}-\d{2}-\d{2})-\d+$/.exec(id);
    if (!m) return null;
    const r = await upstream(m[2]!, (m[1] as Track | undefined) ?? "main");
    const w = r.status === "ready" ? r.questions.find((q) => q.id === id) : undefined;
    return w ? toQuestion(w) : null;
  }
  const db = await admin();
  const { data } = await db.from("ai_questions").select("id, category, prompt, answers").eq("id", id).maybeSingle();
  return data ? toQuestion({ ...data, answers: data.answers as unknown as WireQuestion["answers"] }) : null;
}

export async function aiDailyQuestions(day: string) {
  if (selfHosted()) { const r = await upstream(day, "main"); return r.status === "ready" ? r.questions.map(toQuestion) : []; }
  const w = await loadReady(day, "main");
  return w ? w.map(toQuestion) : [];
}

/** Cheap scheduler check: generate at most one missing round per invocation. */
export async function hasReadyAiDaily(day: string, track: Track = "main"): Promise<boolean> {
  if (selfHosted()) return (await upstream(day, track)).status === "ready";
  return !!(await loadReady(day, track));
}

type RoundRow = { status: string; locked_until: string; error: string | null };
async function rounds(track: Track, D: string) {
  const db = await admin();
  if (track === "main") return {
    get: async () => (await db.from("ai_daily_rounds").select("status, locked_until, error").eq("day", D).maybeSingle()).data as RoundRow | null,
    insert: async (v: Partial<RoundRow>) => (await db.from("ai_daily_rounds").insert({ day: D, ...v })).error,
    takeExpired: async (v: Partial<RoundRow>, now: string) => (await db.from("ai_daily_rounds").update(v).eq("day", D).lt("locked_until", now).select("day")).data?.length ?? 0,
    set: async (v: Partial<RoundRow>) => { await db.from("ai_daily_rounds").update(v).eq("day", D); },
  };
  return {
    get: async () => (await db.from("ai_topic_rounds").select("status, locked_until, error").eq("day", D).eq("topic", track).maybeSingle()).data as RoundRow | null,
    insert: async (v: Partial<RoundRow>) => (await db.from("ai_topic_rounds").insert({ day: D, topic: track, ...v })).error,
    takeExpired: async (v: Partial<RoundRow>, now: string) => (await db.from("ai_topic_rounds").update(v).eq("day", D).eq("topic", track).lt("locked_until", now).select("day")).data?.length ?? 0,
    set: async (v: Partial<RoundRow>) => { await db.from("ai_topic_rounds").update(v).eq("day", D).eq("topic", track); },
  };
}

/** Returns the day's AI round for a track, generating it once (DB lease prevents parallel generation). */
export async function getOrCreateAiDaily(day: string, track: Track = "main"): Promise<DailyStatus> {
  if (selfHosted()) return upstream(day, track);
  const ready = await loadReady(day, track);
  if (ready) return { status: "ready", questions: ready };
  const db = await admin();
  const r = await rounds(track, day);
  const now = new Date().toISOString();
  // Keep a live writer exclusive even when a provider takes longer than one minute.
  // Successful partial batches release this lease immediately for the next poll.
  const lease = new Date(Date.now() + 300_000).toISOString();

  const row = await r.get();
  if (row && row.locked_until > now) {
    return row.status === "failed" ? { status: "failed", error: row.error ?? "Couldn't write today's questions" } : { status: "generating" };
  }
  if (!row) {
    if (await r.insert({ status: "generating", locked_until: lease })) return { status: "generating" };
  } else if (!(await r.takeExpired({ status: "generating", locked_until: lease, error: null }, now))) return { status: "generating" };

  try {
    const saved = await loadSaved(day, track);
    const questions = await generate(day, track, saved);
    const additions = questions.slice(saved.length);
    if (additions.length) {
      const { error } = await db.from("ai_questions").insert(additions.map((q, i) => ({
        id: q.id, day, track, position: saved.length + i, category: q.category, prompt: q.prompt, prompt_key: normalize(q.prompt), answers: q.answers as never,
      })));
      if (error) throw new Error(error.message);
    }
    if (questions.length < 7) {
      await r.set({ status: "generating", error: null, locked_until: new Date(0).toISOString() });
      return { status: "generating" };
    }
    await r.set({ status: "ready", error: null });
    return { status: "ready", questions };
  } catch (e) {
    console.error("AI daily generation failed", track, e);
    const msg = e instanceof Error && /402|credit/i.test(e.message) ? "Out of AI credits — today's questions couldn't be written" : "Couldn't write today's questions — try again in a minute";
    await r.set({ status: "failed", error: msg, locked_until: new Date(Date.now() + 60_000).toISOString() });
    return { status: "failed", error: msg };
  }
}

const BIG_LEAGUE_ANGLES = [
  "major awards and close voting races",
  "championship rosters and forgotten contributors",
  "draft steals, unexpected busts and late-round success",
  "franchise relocations and former identities",
  "record-setting seasons and unusual statistical achievements",
  "iconic nicknames and the stories behind them",
  "famous trades and players who changed teams",
  "rivalries, playoff series and decisive moments",
  "coaches, coordinators and championship staffs",
  "jersey numbers and the players who made them famous",
  "athletes who excelled in more than one role or sport",
  "venues, championship hosts and memorable home fields",
];

const OTHER_SPORT_BRIEFS = [
  "NHL — awards, championships, franchises, nicknames or record-setting players",
  "international soccer — captains, tournaments, transfers, clubs or national teams",
  "tennis — major champions, rankings, rivalries or unusual achievements",
  "golf — major venues, champions, scoring records or memorable duels",
  "Olympics — multiple medals, host cities, national teams or breakthrough champions",
  "college sports — championship programs, coaches, rivalries or future pros",
  "women's sports — leagues, international champions, records or pioneering athletes",
  "combat sports — title reigns, nicknames, weight classes or famous trilogies",
  "motorsport — constructors, circuits, championships or driver achievements",
  "rugby or cricket — World Cups, international sides, venues or star players",
  "track and field — world records, Olympic events or dominant specialists",
  "sports across eras — athletes who crossed leagues, countries or professional sports",
];

function hashText(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return hash;
}

function rotated<T>(items: T[], seed: number): T[] {
  const start = seed % items.length;
  return [...items.slice(start), ...items.slice(0, start)];
}

/** Rotating broad briefs create variety without suggesting exact prompts for the model to copy. */
function sportsBriefs(day: string, attempt: number, count: number): string[] {
  const seed = hashText(`${day}:${attempt}`);
  const otherCount = attempt === 0 ? 2 : Math.max(1, Math.round(count * 2 / 7));
  const other = rotated(OTHER_SPORT_BRIEFS, seed >>> 3).slice(0, otherCount);
  const angles = rotated(BIG_LEAGUE_ANGLES, seed);
  const leagues = rotated(["NBA", "NFL", "MLB"], seed >>> 7);
  const big = Array.from({ length: count - otherCount }, (_, i) => `${leagues[i % leagues.length]} — ${angles[i]}`);
  return [...other, ...big];
}

function cleanPrompt(prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, " ");
  if (clean.length <= 180) return clean;
  return `${clean.slice(0, 177).replace(/\s+\S*$/, "")}…`;
}

async function generate(day: string, track: Track, saved: WireQuestion[]): Promise<WireQuestion[]> {
  // From SPORTS_DAILY_FROM the main Daily Challenge is sports-only too.
  const topicId: ChallengeId | null = track === "main" ? (day >= SPORTS_DAILY_FROM ? "sports" : null) : track;
  const topic = topicId ? CHALLENGES[topicId] : null;
  const apiKey = (process.env["OPENAI_API_KEY"] ? undefined : process.env["LOVABLE_API_KEY"]);
  const openaiKey = process.env["OPENAI_API_KEY"];
  if (!apiKey && !openaiKey) throw new Error("No AI key (LOVABLE_API_KEY or OPENAI_API_KEY)");
  const db = await admin();
  const past: { prompt_key: string }[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db.from("ai_questions").select("prompt_key").order("id").range(offset, offset + 999);
    if (error) throw new Error(error.message);
    past.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  // Bundled bank: exact-match dedup. Past AI prompts: context-aware similarity dedup.
  const bundledKeys = new Set(ALL_QUESTIONS.map((q) => normalize(q.prompt)));
  const used = new Set([...bundledKeys, ...(past ?? []).map((r) => r.prompt_key)]);

  // Lovable gateway when hosted on Lovable; the user's own OpenAI key when self-hosted.
  const runIdFetch = apiKey ? createLovableAiGatewayRunIdFetch() : null;
  const provider = apiKey
    ? createOpenAI({
        baseURL: "https://ai.gateway.lovable.dev/v1",
        apiKey,
        headers: { "Lovable-API-Key": apiKey, "X-Lovable-AIG-SDK": "vercel-ai-sdk" },
        fetch: runIdFetch!.fetch,
      })
    : createOpenAI({ apiKey: openaiKey ?? "" });
  const usedKeys = [...used];
  const aiKeys = (past ?? []).map((r) => r.prompt_key as string);
  const picked: WireQuestion[] = [...saved];

  /** Each wave has at most six concurrent small calls, matching the worker's connection limit. */
  async function requestWave(attempt: number, sizes: number[]): Promise<z.infer<typeof schema>["questions"]> {
    const total = sizes.reduce((sum, size) => sum + size, 0);
    const allBriefs = topicId === "sports" ? sportsBriefs(day, attempt, total) : Array<string>(total).fill("");
    let offset = 0;
    const batches = sizes.map((batchSize) => {
      const briefs = allBriefs.slice(offset, offset + batchSize);
      offset += batchSize;
      return { batchSize, briefs };
    });
    const results = await Promise.all(batches.map(async ({ batchSize, briefs }) => {
      const briefText = briefs.filter(Boolean).map((brief, i) => `${i + 1}. ${brief}`).join("\n");
      const result = streamText({
        model: provider.responses(apiKey ? "openai/gpt-6-astra" : "gpt-5-mini"),
        maxRetries: 0,
        output: Output.object({ schema }),
        instructions:
          "You write questions for Niched, a trivia game where players name ONE thing in a category and score more for valid answers that are less common. " +
          `Write exactly ${batchSize} open-ended 'Name a…' prompts. Make them INTERESTING and specific, never bland category lists such as naming any team or quarterback. ` +
          (topic ? `EVERY prompt must be about ${topic.name} (categories: ${topic.categories.join(", ")}). ` : "Mix categories across food, science, geography, history, music, movies/TV, sports, gaming, brands, nature, literature. ") +
          (briefText ? "Follow each numbered creative brief once, in the given order and sport/league. The briefs are broad directions, not wording to copy. " : "Vary sub-topics and angles so no two prompts feel alike. ") +
          "QUALITY RULES: Keep every prompt under 150 characters. It must have at least 20 clearly correct answers and be quick to understand in one read. Avoid trick wording, 'that starts with…', narrow date ranges, or anything needing research. " +
          "Every answer must be REAL and verifiable; omit anything uncertain, borderline or debatable. " +
          "Each prompt must be unambiguous and clearly different from every past prompt supplied below, not a rewording in the same sport or league. " +
          "For each prompt give 20-24 answers using the most common name, with aliases (alternate spellings, abbreviations, short names). Tier by how often typical players would say it: " +
          "pencil = the obvious top few, paperclip = very common, notebook = common, backpack = less common, goldstar = rare but still recognisable, valedictorian = obscure yet clearly correct and famous within its field. Include several of each tier.",
        messages: [{
          role: "user",
          content: `Date: ${day}\nKnown categories: ${(topic ? topic.categories : CATEGORIES).join(", ")}\n\n${briefText ? `Creative briefs:\n${briefText}\n\n` : ""}Past prompts — exclusions only, do not copy or combine them:\n${usedKeys.slice(-400).join("\n")}`,
        }],
        providerOptions: {
          openai: {
            store: false,
            forceReasoning: true,
            reasoningEffort: "low",
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          },
        },
      });
      try {
        return (await result.output).questions;
      } catch (error) {
        if (error instanceof NoObjectGeneratedError) throw new Error("AI returned an invalid question format", { cause: error });
        throw error;
      }
    }));
    return results.flat();
  }

  function accept(candidates: z.infer<typeof schema>["questions"]) {
    for (const q of candidates) {
      const key = normalize(q.prompt);
      if (!key || q.answers.length < 20 || bundledKeys.has(key) || isRepeatPrompt(q.prompt, aiKeys)) continue;
      usedKeys.push(key);
      aiKeys.push(key);
      picked.push({
        id: track === "main" ? `ai-${day}-${picked.length}` : `ai-${track}-${day}-${picked.length}`,
        category: q.category.trim().slice(0, 40),
        prompt: cleanPrompt(q.prompt),
        answers: q.answers.slice(0, 45).map((a) => ({ name: a.name.trim(), tier: a.tier, aliases: a.aliases.slice(0, 6) })),
      });
      if (picked.length === 7) break;
    }
  }

  // One bounded wave per invocation. Never discard six good questions just because
  // the seventh candidate was a repeat: save them and fill the gap on the next poll.
  const missing = 7 - saved.length;
  const sizes = saved.length === 0 ? [2, 2, 2, 2, 2, 2] : Array<number>(Math.min(6, missing * 2)).fill(1);
  accept(await requestWave(past.length + saved.length, sizes));
  return picked;
}
