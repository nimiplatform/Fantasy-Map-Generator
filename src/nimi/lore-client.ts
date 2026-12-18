import type {
  NimiLocalAppFunctionTool,
  NimiLocalAppTextMessage,
  NimiLocalAppTextPart,
  NimiLocalAppTextTurnItem
} from "@nimiplatform/sdk/app";
import type { NimiJsonObject, NimiJsonValue } from "@nimiplatform/sdk/contracts";
import { type EntityRef, MapEntities } from "@/model/map-entities";
import { Events } from "@/model/story/events";
import { Notes } from "@/model/story/notes";
import { getArea, getAreaUnit, getPeople } from "@/model/units";
import type { SystemBlock } from "@/services/assistant/provider/context";
import type {
  Completion,
  Message,
  TextBlock,
  ToolDefinition,
  ToolInput,
  ToolUseBlock
} from "@/services/assistant/provider/providers";
import { rn, si } from "@/utils/number-utils";
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  NimiConnectionRequiredError,
  registerActiveNimiOperation
} from "./runtime";

export const LORE_SLOT_ID = "lore";
const MAX_NIMI_MESSAGES = 128;
const MAX_NIMI_TOOLS = 64;

const DEFAULT_SYSTEM_PROMPT =
  "You are an expert fantasy worldbuilder assisting a cartographer in Azgaar's Fantasy Map Generator. Write vivid, concrete, internally consistent lore grounded strictly in the map facts provided.";

export type LorePresetId = "world-history" | "entity-lore" | "diplomatic-brief" | "city-guide" | "npcs-hooks";

export interface LoreStreamOptions {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly temperature?: number;
  readonly feature?: string;
  readonly signal?: AbortSignal;
  readonly onDelta: (delta: string) => void;
}

export type LoreStreamResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly finishReason: "stop" | "length" | "tool-calls" | "content-filter";
    }
  | {
      readonly ok: false;
      readonly blocked: true;
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly cancelled: true;
      readonly partialText: string;
    };

export async function streamLoreTurn(options: LoreStreamOptions): Promise<LoreStreamResult> {
  const prompt = options.prompt.trim();
  if (!prompt) throw new Error("Please enter a prompt");

  const feature = options.feature ?? "AI Worldbuilder";
  const guard = await guardNimiRuntime({
    feature,
    action: "ai",
    slotId: LORE_SLOT_ID
  });

  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: true, reason: guard.reason };
    }
    throw new NimiConnectionRequiredError(guard, feature);
  }

  const scope = guard.scope;
  if (scope.signal.aborted || options.signal?.aborted) {
    return { ok: false, cancelled: true, partialText: "" };
  }

  const messages: NimiLocalAppTextMessage[] = [
    { role: "system", text: options.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT },
    { role: "user", text: prompt }
  ];

  const temperature =
    typeof options.temperature === "number" && Number.isFinite(options.temperature)
      ? Math.max(0, Math.min(2, options.temperature))
      : undefined;

  let cancelled = false;
  let cancelStream: (() => Promise<void>) | null = null;
  const triggerCancel = () => {
    cancelled = true;
    void cancelStream?.().catch(() => undefined);
  };

  const unregister = registerActiveNimiOperation(triggerCancel);
  const onScopeAbort = () => triggerCancel();
  const onCallerAbort = () => triggerCancel();
  scope.signal.addEventListener("abort", onScopeAbort, { once: true });
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  let accumulated = "";
  let finishReason: "stop" | "length" | "tool-calls" | "content-filter" = "stop";
  let sawTerminal = false;

  try {
    const stream = await scope.client.ai.text.streamTurn({
      selection: { slotId: LORE_SLOT_ID },
      messages,
      ...(temperature !== undefined ? { temperature } : {})
    });
    cancelStream = () => stream.cancel();

    if (cancelled || scope.signal.aborted || options.signal?.aborted) {
      await stream.cancel().catch(() => undefined);
      return { ok: false, cancelled: true, partialText: accumulated };
    }

    for await (const event of stream) {
      if (cancelled || scope.signal.aborted || options.signal?.aborted) {
        await stream.cancel().catch(() => undefined);
        return { ok: false, cancelled: true, partialText: accumulated };
      }
      if (event.type === "delta") {
        accumulated += event.text;
        options.onDelta(event.text);
      } else if (event.type === "completed") {
        sawTerminal = true;
        finishReason = event.finishReason;
        break;
      } else if (event.type === "failed") {
        sawTerminal = true;
        throw new Error(event.actionHint || `Nimi AI generation failed (${event.reasonCode})`);
      }
    }

    if (cancelled) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }
    if (!sawTerminal) {
      throw new Error("Nimi Runtime stream ended before completion.");
    }
    return { ok: true, text: accumulated, finishReason };
  } catch (error) {
    if (cancelled || options.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true, partialText: accumulated };
    }
    throw error;
  } finally {
    unregister();
    scope.signal.removeEventListener("abort", onScopeAbort);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}

export interface AssistantNimiCompletionInput {
  readonly system: SystemBlock[];
  readonly messages: Message[];
  readonly tools: ToolDefinition[];
  readonly signal?: AbortSignal;
}

/**
 * Executes one Assistant reasoning/tool-calling turn through Nimi Runtime's `lore` slot.
 * Throws `NimiConnectionRequiredError` when the user has not yet connected/configured Nimi.
 */
export async function completeAssistantTurnWithNimi(input: AssistantNimiCompletionInput): Promise<Completion> {
  const guard = await guardNimiRuntime({
    feature: "AI Worldbuilder Assistant",
    action: "ai",
    slotId: LORE_SLOT_ID
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      throw new NimiConnectionRequiredError(guard, "AI Worldbuilder Assistant");
    }
    throw new Error("AI Worldbuilder Assistant unavailable");
  }

  const scope = guard.scope;
  if (input.signal?.aborted || scope.signal.aborted) {
    throw new DOMException("Stopped", "AbortError");
  }

  const messages = toNimiAssistantMessages(input.system, input.messages);
  const tools = toNimiAssistantTools(input.tools);

  let cancelled = false;
  let cancelStream: (() => Promise<void>) | null = null;
  const triggerCancel = () => {
    cancelled = true;
    void cancelStream?.().catch(() => undefined);
  };

  const unregister = registerActiveNimiOperation(triggerCancel);
  const onScopeAbort = () => triggerCancel();
  const onCallerAbort = () => triggerCancel();
  scope.signal.addEventListener("abort", onScopeAbort, { once: true });
  input.signal?.addEventListener("abort", onCallerAbort, { once: true });

  const content: (TextBlock | ToolUseBlock)[] = [];
  let textBuffer = "";
  let truncated = false;
  let usage = { input: 0, output: 0, cached: 0 };
  let sawTerminal = false;

  try {
    const stream = await scope.client.ai.text.streamTurn({
      selection: { slotId: LORE_SLOT_ID },
      messages,
      ...(tools.length ? { tools } : {})
    });
    cancelStream = () => stream.cancel();

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      await stream.cancel().catch(() => undefined);
      throw new DOMException("Stopped", "AbortError");
    }

    for await (const event of stream) {
      if (cancelled || input.signal?.aborted || scope.signal.aborted) {
        await stream.cancel().catch(() => undefined);
        throw new DOMException("Stopped", "AbortError");
      }
      if (event.type === "delta") {
        textBuffer += event.text;
      } else if (event.type === "tool-call") {
        if (textBuffer) {
          content.push({ type: "text", text: textBuffer });
          textBuffer = "";
        }
        const args =
          event.toolCall.arguments &&
          typeof event.toolCall.arguments === "object" &&
          !Array.isArray(event.toolCall.arguments)
            ? (event.toolCall.arguments as ToolInput)
            : {};
        content.push({
          type: "tool_use",
          id: event.toolCall.id,
          name: event.toolCall.name,
          input: args
        });
      } else if (event.type === "completed") {
        sawTerminal = true;
        truncated = event.finishReason === "length";
        const cached = event.usage?.cachedInputTokens ?? 0;
        usage = {
          input: Math.max(0, (event.usage?.promptTokens ?? 0) - cached),
          output: event.usage?.completionTokens ?? 0,
          cached
        };
        break;
      } else if (event.type === "failed") {
        sawTerminal = true;
        throw new Error(event.actionHint || `Nimi AI execution failed (${event.reasonCode})`);
      }
    }

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      throw new DOMException("Stopped", "AbortError");
    }
    if (!sawTerminal) {
      throw new Error("Nimi Runtime stream ended without a terminal event.");
    }
    if (textBuffer) content.push({ type: "text", text: textBuffer });
    return { content, truncated, usage };
  } finally {
    unregister();
    scope.signal.removeEventListener("abort", onScopeAbort);
    input.signal?.removeEventListener("abort", onCallerAbort);
  }
}

export function toNimiAssistantTools(tools: ToolDefinition[]): NimiLocalAppFunctionTool[] {
  return tools.slice(0, MAX_NIMI_TOOLS).map(tool => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input_schema as NimiJsonObject
  }));
}

export function toNimiAssistantMessages(system: SystemBlock[], messages: Message[]): NimiLocalAppTextMessage[] {
  const out: NimiLocalAppTextMessage[] = [];
  const systemText = system
    .map(block => block.text)
    .filter(text => text.trim().length > 0)
    .join("\n\n");
  if (systemText) out.push({ role: "system", text: systemText });

  const toolNamesById = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "assistant") {
      const turnItems: NimiLocalAppTextTurnItem[] = [];
      for (const block of msg.content) {
        if (block.type === "text" && block.text) {
          turnItems.push({ type: "output", output: { type: "text", text: block.text } });
        } else if (block.type === "tool_use") {
          toolNamesById.set(block.id, block.name);
          turnItems.push({
            type: "output",
            output: {
              type: "tool-call",
              toolCall: {
                id: block.id,
                name: block.name,
                arguments: block.input as NimiJsonValue
              }
            }
          });
        }
      }
      if (turnItems.length) out.push({ role: "assistant", text: "", turnItems });
      continue;
    }

    const toolResults: NimiLocalAppTextTurnItem[] = [];
    const userParts: NimiLocalAppTextPart[] = [];
    const userTextLines: string[] = [];

    for (const block of msg.content) {
      if (block.type === "text") {
        if (block.text) {
          userParts.push({ type: "text", text: block.text });
          userTextLines.push(block.text);
        }
      } else if (block.type === "image") {
        userParts.push({
          type: "image-url",
          url: `data:${block.source.media_type};base64,${block.source.data}`
        });
      } else if (block.type === "tool_result") {
        const resultText =
          typeof block.content === "string"
            ? block.content
            : block.content
                .map(part => {
                  if (part.type === "text") return part.text;
                  userParts.push({
                    type: "image-url",
                    url: `data:${part.source.media_type};base64,${part.source.data}`
                  });
                  return "[Image attached below]";
                })
                .join("\n");
        toolResults.push({
          type: "tool-result",
          toolResult: {
            toolCallId: block.tool_use_id,
            toolName: toolNamesById.get(block.tool_use_id) ?? "tool",
            result: resultText,
            ...(block.is_error !== undefined ? { isError: block.is_error } : {})
          }
        });
      }
    }

    if (toolResults.length) {
      out.push({ role: "assistant", text: "", turnItems: toolResults });
    }
    const hasImages = userParts.some(part => part.type === "image-url");
    if (hasImages) {
      out.push({ role: "user", text: userTextLines.join("\n"), parts: userParts });
    } else if (userTextLines.length) {
      out.push({ role: "user", text: userTextLines.join("\n\n") });
    }
  }

  if (out.length > MAX_NIMI_MESSAGES) {
    return [out[0], ...out.slice(-(MAX_NIMI_MESSAGES - 1))];
  }
  return out;
}

/** Collect a concise, factual summary of the live generated map for grounded lore prompts. */
export function buildLiveMapSummary(): string {
  if (typeof pack === "undefined" || !pack?.cells || typeof options === "undefined") {
    return "Fantasy world map (procedural data unavailable).";
  }

  const worldName = options.map.lore.name || "Unnamed World";
  const states = pack.states.filter(s => s.i && !s.removed);
  const burgs = pack.burgs.filter(b => b && typeof b !== "number" && b.i && !b.removed);
  const cultures = pack.cultures.filter(c => c.i && !c.removed);
  const religions = pack.religions.filter(r => r.i && !r.removed);
  const rivers = pack.rivers ?? [];
  const markers = pack.markers ?? [];

  const topStates = [...states]
    .sort((a, b) => (b.area || 0) - (a.area || 0))
    .slice(0, 6)
    .map(s => {
      const cap = pack.burgs[s.capital];
      const capName = cap && typeof cap !== "number" ? cap.name : "";
      const pop = si(getPeople(s.rural || 0, s.urban || 0));
      const area = `${si(getArea(s.area || 0))} ${getAreaUnit()}`;
      return `${s.fullName || s.name} (capital: ${capName || "none"}, pop: ${pop}, area: ${area})`;
    });

  const topBurgs = [...burgs]
    .sort((a, b) => (b.population || 0) - (a.population || 0))
    .slice(0, 6)
    .map(b => {
      const stateName = b.state ? pack.states[b.state]?.name : "Neutral";
      const pop = si(getPeople(0, b.population || 0));
      return `${b.name} (${stateName || "Neutral"}, pop: ${pop}${b.capital ? ", capital" : ""}${b.port ? ", port" : ""})`;
    });

  const lines = [
    `World: ${worldName} (seed: ${options.map.seed})`,
    `Scale: ${states.length} states, ${burgs.length} burgs, ${cultures.length} cultures, ${religions.length} religions, ${rivers.length} rivers, ${markers.length} markers`
  ];
  if (topStates.length) lines.push(`Major states: ${topStates.join("; ")}`);
  if (topBurgs.length) lines.push(`Major burgs: ${topBurgs.join("; ")}`);
  if (cultures.length) {
    lines.push(
      `Cultures: ${cultures
        .slice(0, 8)
        .map(c => c.name)
        .join(", ")}`
    );
  }
  if (religions.length) {
    lines.push(
      `Religions: ${religions
        .slice(0, 6)
        .map(r => `${r.name} (${r.type || "faith"})`)
        .join(", ")}`
    );
  }
  if (rivers.length) {
    const majorRivers = [...rivers]
      .sort((a, b) => (b.length || 0) - (a.length || 0))
      .slice(0, 5)
      .map(r => `${r.name} ${r.type || "River"}`);
    lines.push(`Major rivers: ${majorRivers.join(", ")}`);
  }
  const activeWars = Events.list({ type: "war", ongoing: true }).slice(0, 4);
  if (activeWars.length) {
    lines.push(`Ongoing conflicts: ${activeWars.map(w => w.name).join("; ")}`);
  }
  return lines.join("\n");
}

export function describeEntityForPrompt(ref: EntityRef): string {
  const name = MapEntities.getName(ref) || MapEntities.key(ref);
  const typeLabel = MapEntities.getTypeLabel(ref.type);
  const existingNote = (Notes.get(ref) || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const details: string[] = [`${typeLabel}: ${name}`];

  if (typeof pack !== "undefined" && pack) {
    if (ref.type === "burg") {
      const burg = pack.burgs[ref.id];
      if (burg && typeof burg !== "number" && !burg.removed) {
        const state = burg.state ? pack.states[burg.state] : undefined;
        const culture = burg.culture ? pack.cultures[burg.culture] : undefined;
        const biome = pack.biomes[pack.cells.biome[burg.cell]];
        const features = [
          burg.capital ? "capital" : "",
          burg.port ? "port" : "",
          burg.citadel ? "citadel" : "",
          burg.walls ? "walled" : "",
          burg.plaza ? "grand plaza" : "",
          burg.temple ? "temple" : "",
          burg.shanty ? "shantytown" : ""
        ].filter(Boolean);
        details.push(
          `State: ${state?.fullName || state?.name || "Independent"}`,
          `Culture: ${culture?.name || "Unknown"}`,
          `Population: ${si(getPeople(0, burg.population || 0))}`,
          `Biome: ${biome?.name || "Temperate"}`,
          `Settlement type: ${burg.type || "Generic"}${features.length ? ` (${features.join(", ")})` : ""}`
        );
      }
    } else if (ref.type === "state") {
      const state = pack.states[ref.id];
      if (state && !state.removed) {
        const cap = pack.burgs[state.capital];
        const culture = pack.cultures[state.culture];
        const neighbors = (state.neighbors ?? [])
          .filter(id => id && pack.states[id] && !pack.states[id].removed)
          .map(id => {
            const rel = state.diplomacy?.[id] || "Neutral";
            return `${pack.states[id].name} (${rel})`;
          });
        details.push(
          `Full name: ${state.fullName || state.name}`,
          `Form: ${state.formName || state.form || "Realm"}`,
          `Capital: ${cap && typeof cap !== "number" ? cap.name : "None"}`,
          `Culture: ${culture?.name || "Unknown"}`,
          `Population: ${si(getPeople(state.rural || 0, state.urban || 0))}`,
          `Area: ${si(getArea(state.area || 0))} ${getAreaUnit()}`,
          `Burgs: ${state.burgs || 0}`
        );
        if (neighbors.length) details.push(`Neighbors & diplomacy: ${neighbors.join(", ")}`);
      }
    } else if (ref.type === "marker") {
      const marker = pack.markers.find(m => m.i === ref.id);
      if (marker) {
        const cell = marker.cell;
        const state = cell !== undefined ? pack.states[pack.cells.state[cell]] : undefined;
        const biome = cell !== undefined ? pack.biomes[pack.cells.biome[cell]] : undefined;
        details.push(
          `Marker type: ${marker.type || "Point of interest"}`,
          `Region: ${state?.i ? state.fullName || state.name : "Wildlands"}`,
          `Biome: ${biome?.name || "Unknown"}`
        );
      }
    } else if (ref.type === "river") {
      const river = pack.rivers.find(r => r.i === ref.id);
      if (river) {
        details.push(`River type: ${river.type || "River"}`, `Length: ${rn(river.length || 0)} map units`);
      }
    }
  }

  if (existingNote) details.push(`Existing note excerpt: ${existingNote.slice(0, 400)}`);
  return details.join("\n");
}

export function buildGroundedLorePrompt(preset: LorePresetId, targetRef?: EntityRef): string {
  const worldSummary = buildLiveMapSummary();

  if (preset === "entity-lore" && targetRef) {
    const entityBlock = describeEntityForPrompt(targetRef);
    return [
      "Write a rich, atmospheric encyclopedia entry (2-3 concise paragraphs plus 2-3 notable local hooks or rumors) for this map location, grounded in the world facts below.",
      "",
      "## Target Entity",
      entityBlock,
      "",
      "## World Context",
      worldSummary
    ].join("\n");
  }

  if (preset === "diplomatic-brief") {
    return [
      "Write a concise diplomatic & geopolitical intelligence brief covering the balance of power, key rivalries, alliances, trade chokepoints, and flashpoints on this map.",
      "",
      "## World Context",
      worldSummary
    ].join("\n");
  }

  if (preset === "city-guide") {
    const targetBlock = targetRef ? `\n## Featured Settlement\n${describeEntityForPrompt(targetRef)}\n` : "";
    return [
      "Write a vivid traveler's guide describing the architecture, atmosphere, districts, local trade, and notable landmarks of this settlement (or the largest capital if none is specified).",
      targetBlock,
      "## World Context",
      worldSummary
    ].join("\n");
  }

  if (preset === "npcs-hooks") {
    const targetBlock = targetRef ? `\n## Focus Location\n${describeEntityForPrompt(targetRef)}\n` : "";
    return [
      "Create 3 memorable NPCs (name, role, motivation, secret) and 3 tabletop RPG adventure hooks directly tied to the states, cities, cultures, and borders on this map.",
      targetBlock,
      "## World Context",
      worldSummary
    ].join("\n");
  }

  return [
    "Write a compelling world overview and founding history (3 short sections: Geography & Peoples, Rise of Realms, Current Tensions) grounded strictly in this generated fantasy map.",
    "",
    "## World Context",
    worldSummary
  ].join("\n");
}
