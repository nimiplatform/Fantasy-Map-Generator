// @vitest-environment jsdom
import type { NimiAppScope, NimiRequireRuntimeBlockedResult, NimiShellElement } from "@nimiplatform/app-shell";
import type {
  NimiLocalAppAssetRecord,
  NimiLocalAppScenarioJob,
  NimiLocalAppScenarioJobEvent,
  NimiLocalAppTextTurnEvent
} from "@nimiplatform/sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiArtStudio } from "@/controllers/ai-art-studio";
import { AiGenerator } from "@/controllers/ai-generator";
import { generateMapArtwork } from "./art-client";
import { completeAssistantTurnWithNimi, streamLoreTurn } from "./lore-client";
import {
  attachNimiShell,
  getNimiSessionState,
  initNimiLifecycle,
  isNimiConnectionRequiredError,
  isNimiSlotConfigured,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  onNimiSessionCleared,
  resetNimiLifecycleForTests,
  setRequireRuntimeOverride
} from "./runtime";
import {
  ARCHIVE_INDEX_PATH,
  clearWorldArchiveCache,
  computePrefixedSha256,
  getCachedArchivedWorlds,
  listArchivedWorldsPassive,
  loadWorldFromNimiPc,
  removeWorldFromNimiPc,
  saveWorldToNimiPc
} from "./world-archive";

function makeMockShell(
  initialScope: NimiAppScope | null = null,
  slotStates?: Record<string, { modelName: string; source: string; posture: string; ready?: boolean }>
): NimiShellElement & EventTarget {
  const target = new EventTarget();
  const shell = Object.assign(target, {
    scope: initialScope,
    snapshot: {
      identity: initialScope
        ? { status: "signed-in", user: { displayName: "Cartographer", handle: "carto" } }
        : { status: "signed-out", user: null },
      pendingRevocation: false
    },
    getSlotState: vi.fn((slotId: string) => {
      const custom = slotStates?.[slotId];
      if (custom) {
        return {
          slotId,
          capabilityContract: slotId === "lore" ? "text.generate" : "image.generate",
          label: slotId,
          ...custom
        };
      }
      return {
        slotId,
        capabilityContract: slotId === "lore" ? "text.generate" : "image.generate",
        label: slotId,
        modelName: slotId === "lore" ? "test-lore-model" : "test-art-model",
        source: "cloud",
        posture: "cloud-configured",
        ready: true
      };
    }),
    openCenter: vi.fn(),
    requireRuntime: vi.fn()
  });
  return shell as unknown as NimiShellElement & EventTarget;
}

interface InMemoryAsset {
  bytes: Uint8Array;
  record: NimiLocalAppAssetRecord;
}

function createInMemoryAssets() {
  const store = new Map<string, InMemoryAsset>();
  const writeCalls: Array<{
    relativePath: string;
    overwrite?: boolean;
    expectedSha256?: string;
    sizeBytes: number;
  }> = [];

  async function collectBytes(body: Uint8Array | Blob | AsyncIterable<Uint8Array>): Promise<Uint8Array> {
    if (ArrayBuffer.isView(body)) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
    }
    if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of body) {
      const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice();
      chunks.push(view);
      total += view.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  const assets = {
    stat: vi.fn(async (relativePath: string) => {
      const entry = store.get(relativePath);
      if (!entry) throw Object.assign(new Error("NOT_FOUND"), { status: 404, code: "APP_STORAGE_ENTRY_NOT_FOUND" });
      return entry.record;
    }),
    list: vi.fn(async ({ prefix }: { prefix: string }) => ({
      assets: [...store.values()].filter(v => v.record.relativePath.startsWith(prefix)).map(v => v.record),
      nextCursor: ""
    })),
    write: vi.fn(
      async (input: {
        relativePath: string;
        body: Uint8Array | Blob | AsyncIterable<Uint8Array>;
        mediaType?: string;
        overwrite?: boolean;
        expectedSha256?: string;
      }) => {
        if (input.expectedSha256 !== undefined && input.overwrite !== undefined) {
          throw new Error("SDK contract violation: expectedSha256 must not be combined with overwrite");
        }
        const existing = store.get(input.relativePath);
        if (input.expectedSha256 !== undefined) {
          if (!existing || existing.record.sha256 !== input.expectedSha256) {
            throw Object.assign(new Error("Content conflict: sha256 mismatch"), {
              status: 409,
              reasonCode: "APP_STORAGE_CONTENT_CONFLICT"
            });
          }
        } else if (input.overwrite === false && existing) {
          throw Object.assign(new Error("Already exists"), {
            status: 409,
            reasonCode: "APP_STORAGE_ENTRY_ALREADY_EXISTS"
          });
        }

        const bytes = await collectBytes(input.body);
        const sha256 = await computePrefixedSha256(bytes);
        const now = new Date().toISOString();
        const record: NimiLocalAppAssetRecord = {
          relativePath: input.relativePath,
          mediaType: input.mediaType,
          sizeBytes: bytes.byteLength,
          sha256,
          createdAt: existing?.record.createdAt ?? now,
          updatedAt: now
        };
        store.set(input.relativePath, { bytes, record });
        writeCalls.push({
          relativePath: input.relativePath,
          overwrite: input.overwrite,
          expectedSha256: input.expectedSha256,
          sizeBytes: bytes.byteLength
        });
        return record;
      }
    ),
    read: vi.fn(async ({ relativePath }: { relativePath: string }) => {
      const entry = store.get(relativePath);
      if (!entry) throw Object.assign(new Error("not-found"), { code: "not-found" });
      const data = entry.bytes;
      return {
        asset: entry.record,
        range: { offset: 0, length: data.byteLength, totalSize: data.byteLength },
        body: {
          async *[Symbol.asyncIterator]() {
            yield data;
          }
        }
      };
    }),
    remove: vi.fn(async (relativePath: string) => {
      const existed = store.delete(relativePath);
      return { removed: existed };
    })
  };

  return { assets, store, writeCalls };
}

function makeMockScope(overrides?: {
  viewKey?: string;
  signal?: AbortSignal;
  streamTurn?: ReturnType<typeof vi.fn>;
  scenarioJobs?: Record<string, unknown>;
  artifacts?: Record<string, unknown>;
  aiConfig?: Record<string, unknown>;
  assets?: ReturnType<typeof createInMemoryAssets>["assets"];
}): NimiAppScope {
  const controller = new AbortController();
  const { assets } = createInMemoryAssets();
  return {
    viewKey: overrides?.viewKey ?? "acct-alpha",
    signal: overrides?.signal ?? controller.signal,
    client: {
      ai: {
        text: {
          streamTurn: overrides?.streamTurn ?? vi.fn()
        },
        scenarioJobs: overrides?.scenarioJobs ?? {},
        artifacts: overrides?.artifacts ?? {}
      },
      ...(overrides?.aiConfig ? { aiConfig: overrides.aiConfig } : {}),
      storage: {
        assets: overrides?.assets ?? assets
      }
    }
  } as unknown as NimiAppScope;
}

beforeEach(() => {
  resetNimiLifecycleForTests();
  clearWorldArchiveCache();
  document.body.innerHTML = `<div id="dialogs"></div><svg id="map"></svg>`;
  localStorage.clear();
  (globalThis as Record<string, unknown>).__NIMI_APP_SHELL_BOOTSTRAP__ = {
    appId: "io.github.nimiplatform.fantasy-map-generator",
    accessMode: "guest-preview"
  };
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__NIMI_APP_SHELL_BOOTSTRAP__;
  resetNimiLifecycleForTests();
  clearWorldArchiveCache();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("Nimi guest-preview passive startup", () => {
  it("attaches passively without calling requireNimiRuntime or opening Nimi Center", async () => {
    const requireSpy = vi.fn();
    setRequireRuntimeOverride(requireSpy);
    const shell = makeMockShell(null);
    attachNimiShell(shell);
    initNimiLifecycle();

    expect(requireSpy).not.toHaveBeenCalled();
    expect(shell.openCenter).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(false);

    const passive = await listArchivedWorldsPassive();
    expect(passive).toEqual({ connected: false, viewKey: null, entries: [] });
    expect(requireSpy).not.toHaveBeenCalled();
    expect(document.getElementById("nimiGuestImportBanner")).toBeNull();
  });

  it("uses isNimiSlotReady to evaluate configured vs unconfigured slot readiness", () => {
    const shell = makeMockShell(null, {
      lore: { modelName: "llama-3", source: "local", posture: "local-configured", ready: true },
      art: { modelName: "", source: "unset", posture: "unconfigured", ready: false }
    });
    attachNimiShell(shell);

    const state = getNimiSessionState();
    expect(state.slotModels.lore?.ready).toBe(true);
    expect(state.slotModels.art?.ready).toBe(false);
    expect(isNimiSlotConfigured("lore")).toBe(true);
    expect(isNimiSlotConfigured("art")).toBe(false);
    expect(
      isNimiSlotReady({
        slotId: "lore",
        capabilityContract: "text.generate",
        label: "Lore",
        modelName: "m",
        source: "cloud",
        posture: "cloud-configured",
        ready: true
      })
    ).toBe(true);
    expect(
      isNimiSlotReady({
        slotId: "art",
        capabilityContract: "image.generate",
        label: "Art",
        modelName: "",
        source: "unset",
        posture: "unconfigured",
        ready: false
      })
    ).toBe(false);
  });
});

describe("Nimi lore streaming & cancellation (slot: lore)", () => {
  it("cancels cleanly without error when runtime requires connection", async () => {
    const blocked: NimiRequireRuntimeBlockedResult = {
      ok: false,
      reason: "disconnected",
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: "lore"
    };
    const requireSpy = vi.fn(async () => blocked);
    setRequireRuntimeOverride(requireSpy);

    const outcome = await streamLoreTurn({
      prompt: "Describe the northern kingdom",
      onDelta: () => {}
    });

    expect(requireSpy).toHaveBeenCalledWith({
      feature: "AI Worldbuilder",
      action: "ai",
      slotId: "lore"
    });
    expect(outcome).toEqual({ ok: false, blocked: true, reason: "disconnected" });
  });

  it("streams text deltas through scope.client.ai.text.streamTurn and returns completed text", async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const events: NimiLocalAppTextTurnEvent[] = [
      { type: "delta", sequence: "1", traceId: "t1", itemIndex: 0, text: "The coastal citadel " },
      { type: "delta", sequence: "2", traceId: "t1", itemIndex: 0, text: "of Velguard stands tall." },
      { type: "completed", sequence: "3", traceId: "t1", finishReason: "stop" }
    ];
    const streamTurn = vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        for (const event of events) yield event;
      },
      cancel: cancelSpy
    }));
    const scope = makeMockScope({ streamTurn });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const received: string[] = [];
    const outcome = await streamLoreTurn({
      prompt: "Write Velguard lore",
      temperature: 0.7,
      onDelta: chunk => received.push(chunk)
    });

    expect(streamTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { slotId: "lore" },
        temperature: 0.7
      })
    );
    expect(received).toEqual(["The coastal citadel ", "of Velguard stands tall."]);
    expect(outcome).toEqual({
      ok: true,
      text: "The coastal citadel of Velguard stands tall.",
      finishReason: "stop"
    });
  });

  it("aborts in-flight stream on nimi:revoked and calls stream.cancel()", async () => {
    const cancelSpy = vi.fn(async () => undefined);
    let releaseSecond!: () => void;
    const secondWait = new Promise<void>(resolve => {
      releaseSecond = resolve;
    });

    const streamTurn = vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "delta", sequence: "1", traceId: "t2", itemIndex: 0, text: "Partial " };
        await secondWait;
        yield { type: "delta", sequence: "2", traceId: "t2", itemIndex: 0, text: "never shown" };
      },
      cancel: () => {
        cancelSpy();
        releaseSecond();
        return Promise.resolve();
      }
    }));

    const scope = makeMockScope({ streamTurn });
    const shell = makeMockShell(scope);
    attachNimiShell(shell);
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const chunks: string[] = [];
    const run = streamLoreTurn({
      prompt: "Long history",
      onDelta: chunk => {
        chunks.push(chunk);
        shell.dispatchEvent(new CustomEvent("nimi:revoked"));
      }
    });

    const outcome = await run;
    expect(cancelSpy).toHaveBeenCalled();
    expect(outcome).toEqual({ ok: false, cancelled: true, partialText: "Partial " });
    expect(chunks).toEqual(["Partial "]);
  });

  it("bridges Assistant tool calls through completeAssistantTurnWithNimi", async () => {
    const streamTurn = vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "delta", sequence: "1", traceId: "t3", itemIndex: 0, text: "Checking burgs..." };
        yield {
          type: "tool-call",
          sequence: "2",
          traceId: "t3",
          itemIndex: 1,
          toolCall: { id: "call-1", name: "read_map", arguments: { code: "return pack.burgs.length;" } }
        };
        yield {
          type: "completed",
          sequence: "3",
          traceId: "t3",
          finishReason: "tool-calls",
          usage: { promptTokens: 120, completionTokens: 30, cachedInputTokens: 20 }
        };
      },
      cancel: async () => undefined
    }));
    const scope = makeMockScope({ streamTurn });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const result = await completeAssistantTurnWithNimi({
      system: [{ type: "text", text: "System prompt" }],
      messages: [{ role: "user", content: [{ type: "text", text: "How many burgs?" }] }],
      tools: [
        {
          name: "read_map",
          description: "Run read-only JS",
          input_schema: { type: "object", properties: { code: { type: "string" } } }
        }
      ]
    });

    expect(result.content).toEqual([
      { type: "text", text: "Checking burgs..." },
      { type: "tool_use", id: "call-1", name: "read_map", input: { code: "return pack.burgs.length;" } }
    ]);
    expect(result.usage).toEqual({ input: 100, output: 30, cached: 20 });
  });

  it("throws NimiConnectionRequiredError for Assistant when disconnected", async () => {
    setRequireRuntimeOverride(async () => ({
      ok: false,
      reason: "disconnected",
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: "lore"
    }));

    await expect(
      completeAssistantTurnWithNimi({
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        tools: []
      })
    ).rejects.toSatisfy((error: unknown) => isNimiConnectionRequiredError(error));
  });
});

describe("Nimi optional scene/emblem art (slot: art, image.generate)", () => {
  it("submits image-generate job, subscribes to progress, and reads artifact bytes", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const submittedJob: NimiLocalAppScenarioJob = {
      jobId: "job-art-1",
      scenarioType: "image-generate",
      status: "queued",
      progressPercent: 0,
      progressCurrentStep: 0,
      progressTotalSteps: 2,
      reasonCode: "",
      reasonDetail: "",
      artifacts: [],
      traceId: "tr-1",
      createdAt: null,
      updatedAt: null
    };
    const completedJob: NimiLocalAppScenarioJob = {
      ...submittedJob,
      status: "completed",
      progressPercent: 100,
      progressCurrentStep: 2,
      artifacts: [
        {
          artifactRole: "primary",
          artifactId: "art-1",
          mimeType: "image/png",
          bytes: new Uint8Array(),
          sizeBytes: pngBytes.byteLength,
          sha256: "sha256:00",
          durationMs: 0,
          width: 1024,
          height: 576,
          sampleRateHz: 0,
          channels: 0
        }
      ]
    };

    const submit = vi.fn(async () => ({ job: submittedJob }));
    const subscribe = vi.fn(async () => ({
      async *[Symbol.asyncIterator](): AsyncGenerator<NimiLocalAppScenarioJobEvent> {
        yield {
          eventType: "running",
          sequence: "1",
          traceId: "tr-1",
          timestamp: null,
          job: { ...submittedJob, status: "running", progressPercent: 50, progressCurrentStep: 1 }
        };
        yield {
          eventType: "completed",
          sequence: "2",
          traceId: "tr-1",
          timestamp: null,
          job: completedJob
        };
      },
      cancel: async () => undefined
    }));
    const readArtifact = vi.fn(async () => ({
      bytes: pngBytes,
      mimeType: "image/png",
      sizeBytes: pngBytes.byteLength
    }));

    const scope = makeMockScope({
      scenarioJobs: { submit, subscribe, get: vi.fn(), cancel: vi.fn() },
      artifacts: { read: readArtifact }
    });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const progressSteps: string[] = [];
    const result = await generateMapArtwork({
      prompt: "Harbor city of Velguard at dusk",
      aspectRatio: "16:9",
      onProgress: p => progressSteps.push(`${p.status}:${p.progressPercent}`)
    });

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "image-generate",
        prompt: "Harbor city of Velguard at dusk",
        size: "",
        aspectRatio: "",
        quality: "",
        style: "",
        outputFormat: "png"
      }),
      expect.objectContaining({ selection: { slotId: "art" } })
    );
    expect(readArtifact).toHaveBeenCalledWith("art-1");
    expect(progressSteps).toEqual(["queued:0", "running:50", "completed:100"]);
    expect(result).toEqual({
      ok: true,
      bytes: pngBytes,
      mimeType: "image/png",
      width: 1024,
      height: 576,
      jobId: "job-art-1",
      artifactId: "art-1"
    });
  });

  it("negotiates pixel size and folds style into prompt for local Stable Diffusion profiles", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const submit = vi.fn(async () => ({
      job: {
        jobId: "job-sd-1",
        scenarioType: "image-generate",
        status: "completed",
        progressPercent: 100,
        progressCurrentStep: 1,
        progressTotalSteps: 1,
        reasonCode: "",
        reasonDetail: "",
        artifacts: [
          {
            artifactRole: "primary",
            artifactId: "art-sd-1",
            mimeType: "image/png",
            bytes: pngBytes,
            sizeBytes: pngBytes.byteLength,
            sha256: "sha256:sd",
            durationMs: 0,
            width: 1344,
            height: 768,
            sampleRateHz: 0,
            channels: 0
          }
        ],
        traceId: "tr-sd",
        createdAt: null,
        updatedAt: null
      } as NimiLocalAppScenarioJob
    }));

    const aiConfigGet = vi.fn(async () => ({
      config: null,
      revision: "rev-1",
      effectiveSelections: [
        {
          capabilityContract: "image.generate",
          state: "ready",
          reasons: [],
          resource: {
            oneofKind: "local",
            local: {
              loadoutRef: "sdxl-local",
              label: "Local SDXL",
              capabilityContract: "image.generate",
              implementation: { implementationId: "sdcpp", driverId: "stablediffusion", driverDialect: "sdcpp" },
              implementationSupportedFeatures: [],
              configuredFeatures: [],
              state: "ready",
              reasons: [],
              capabilityProfile: {
                wireDialect: "sdcpp",
                inputRoles: [],
                silentIgnoreFields: [],
                detail: {
                  oneofKind: "image",
                  image: {
                    supportedBackgrounds: [],
                    supportedControlTypes: [],
                    supportedOutputFormats: ["png"],
                    supportedSizes: [],
                    supportedAspectRatios: [],
                    supportsNegativePrompt: true,
                    supportsSeed: true,
                    supportsStrength: false,
                    supportedScales: []
                  }
                }
              }
            }
          }
        }
      ]
    }));

    const scope = makeMockScope({
      aiConfig: { get: aiConfigGet },
      scenarioJobs: { submit, subscribe: vi.fn(), get: vi.fn(), cancel: vi.fn() },
      artifacts: { read: vi.fn() }
    });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const wide = await generateMapArtwork({
      prompt: "Harbor city of Velguard at dusk",
      aspectRatio: "16:9",
      style: "antique copperplate engraving",
      negativePrompt: "modern cars"
    });
    expect(wide.ok).toBe(true);
    expect(aiConfigGet).toHaveBeenCalledWith({ slotId: "art" });
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "image-generate",
        prompt: "Harbor city of Velguard at dusk\nStyle: antique copperplate engraving",
        negativePrompt: "modern cars",
        size: "1344x768",
        aspectRatio: "",
        quality: "",
        style: "",
        outputFormat: "png"
      }),
      expect.objectContaining({ selection: { slotId: "art" } })
    );

    await generateMapArtwork({ prompt: "Royal emblem", aspectRatio: "1:1" });
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ size: "1024x1024", aspectRatio: "", quality: "", style: "" }),
      expect.anything()
    );

    await generateMapArtwork({ prompt: "Regional plate", aspectRatio: "4:3" });
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ size: "1152x896", aspectRatio: "", quality: "", style: "" }),
      expect.anything()
    );
  });

  it("uses supportedAspectRatios for cloud profiles and closest pixel supportedSizes when aspect ratios are empty", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const submit = vi.fn(async () => ({
      job: {
        jobId: "job-cloud-1",
        scenarioType: "image-generate",
        status: "completed",
        progressPercent: 100,
        progressCurrentStep: 1,
        progressTotalSteps: 1,
        reasonCode: "",
        reasonDetail: "",
        artifacts: [
          {
            artifactRole: "primary",
            artifactId: "art-cloud-1",
            mimeType: "image/png",
            bytes: pngBytes,
            sizeBytes: pngBytes.byteLength,
            sha256: "sha256:cloud",
            durationMs: 0,
            width: 1408,
            height: 768,
            sampleRateHz: 0,
            channels: 0
          }
        ],
        traceId: "tr-cloud",
        createdAt: null,
        updatedAt: null
      } as NimiLocalAppScenarioJob
    }));

    const aiConfigGet = vi
      .fn()
      .mockResolvedValueOnce({
        config: null,
        revision: "rev-cloud",
        effectiveSelections: [
          {
            capabilityContract: "image.generate",
            state: "ready",
            reasons: [],
            resource: {
              oneofKind: "cloud",
              cloud: {
                connector: { connectorRef: "c-1", label: "Cloud", provider: "google", state: "ready", reasons: [] },
                target: {
                  connectorRef: "c-1",
                  label: "Cloud Image",
                  capabilityContract: "image.generate",
                  target: {
                    provider: "google",
                    modelId: "image-model",
                    wireDialect: "gemini",
                    targetSource: "catalog"
                  },
                  supportedFeatures: [],
                  state: "ready",
                  reasons: [],
                  capabilityProfile: {
                    wireDialect: "gemini",
                    inputRoles: [],
                    silentIgnoreFields: [],
                    detail: {
                      oneofKind: "image",
                      image: {
                        supportedBackgrounds: [],
                        supportedControlTypes: [],
                        supportedOutputFormats: ["png", "jpeg"],
                        supportedSizes: ["1K", "2K", "4K"],
                        supportedAspectRatios: ["1:1", "16:9", "4:3", "3:4"],
                        supportsNegativePrompt: false,
                        supportsSeed: false,
                        supportsStrength: false,
                        supportedScales: []
                      }
                    }
                  }
                }
              }
            }
          }
        ]
      })
      .mockResolvedValueOnce({
        config: null,
        revision: "rev-sized",
        effectiveSelections: [
          {
            capabilityContract: "image.generate",
            state: "ready",
            reasons: [],
            resource: null,
            capabilityProfile: {
              wireDialect: "openai",
              inputRoles: [],
              silentIgnoreFields: [],
              detail: {
                oneofKind: "image",
                image: {
                  supportedBackgrounds: [],
                  supportedControlTypes: [],
                  supportedOutputFormats: ["png"],
                  supportedSizes: ["1024x1024", "1536x1024", "1024x1536"],
                  supportedAspectRatios: [],
                  supportsNegativePrompt: true,
                  supportsSeed: false,
                  supportsStrength: false,
                  supportedScales: []
                }
              }
            }
          }
        ]
      });

    const scope = makeMockScope({
      aiConfig: { get: aiConfigGet },
      scenarioJobs: { submit, subscribe: vi.fn(), get: vi.fn(), cancel: vi.fn() },
      artifacts: { read: vi.fn() }
    });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    await generateMapArtwork({
      prompt: "Sunlit mountain pass",
      aspectRatio: "16:9",
      style: "painterly",
      negativePrompt: "watermark"
    });
    expect(submit).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        prompt: "Sunlit mountain pass\nStyle: painterly",
        negativePrompt: "",
        size: "",
        aspectRatio: "16:9",
        quality: "",
        style: "",
        outputFormat: "png"
      }),
      expect.objectContaining({ selection: { slotId: "art" } })
    );

    await generateMapArtwork({
      prompt: "Sunlit mountain pass",
      aspectRatio: "16:9"
    });
    expect(submit).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        size: "1536x1024",
        aspectRatio: "",
        quality: "",
        style: "",
        outputFormat: "png"
      }),
      expect.objectContaining({ selection: { slotId: "art" } })
    );
  });

  it("cancels running artwork job via scenarioJobs.cancel when aborted", async () => {
    const cancelJob = vi.fn(async () => ({ job: { jobId: "job-art-2", status: "canceled" } }));
    let unblock!: () => void;
    const wait = new Promise<void>(resolve => {
      unblock = resolve;
    });
    const scope = makeMockScope({
      scenarioJobs: {
        submit: vi.fn(async () => ({
          job: {
            jobId: "job-art-2",
            scenarioType: "image-generate",
            status: "running",
            progressPercent: 10,
            progressCurrentStep: 0,
            progressTotalSteps: 1,
            reasonCode: "",
            reasonDetail: "",
            artifacts: [],
            traceId: "tr-2",
            createdAt: null,
            updatedAt: null
          }
        })),
        subscribe: vi.fn(async () => ({
          [Symbol.asyncIterator]() {
            return {
              async next() {
                await wait;
                return { done: true as const, value: undefined };
              }
            };
          },
          cancel: async () => {
            unblock();
          }
        })),
        cancel: cancelJob,
        get: vi.fn()
      }
    });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const controller = new AbortController();
    const pending = generateMapArtwork({
      prompt: "Ancient volcanic fortress",
      signal: controller.signal,
      onProgress: () => controller.abort()
    });
    const result = await pending;
    expect(result).toEqual({ ok: false, cancelled: true });
    expect(cancelJob).toHaveBeenCalledWith("job-art-2", "user_cancelled");
  });
});

describe("Nimi PC World Archive (storage.assets) & account isolation", () => {
  it("saves large (>256 KiB) .map worlds via storage.assets with expectedSha256 atomic index commits", async () => {
    const { assets, writeCalls } = createInMemoryAssets();
    const scope = makeMockScope({ viewKey: "acct-1", assets });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const largeMapData = `1.162.0|File can be loaded in azgaar.github.io/Fantasy-Map-Generator|2026-12-18|42|1000|600|1001\r\n${"x".repeat(320 * 1024)}`;
    const first = await saveWorldToNimiPc({
      name: "Aethelgard",
      seed: "42",
      mapId: 1001,
      version: "1.162.0",
      viewOnly: false,
      mapData: largeMapData,
      stats: { states: 12, burgs: 90, cultures: 8, rivers: 34 }
    });
    expect(first.status).toBe("saved");
    if (first.status !== "saved") return;

    // First index commit must use overwrite: false (never combining overwrite + expectedSha256)
    const firstIndexWrite = writeCalls.find(call => call.relativePath === ARCHIVE_INDEX_PATH);
    expect(firstIndexWrite?.overwrite).toBe(false);
    expect(firstIndexWrite?.expectedSha256).toBeUndefined();

    // Second save must advance index conditionally with expectedSha256 (and NO overwrite)
    const second = await saveWorldToNimiPc({
      name: "Sunken Reach",
      seed: "99",
      mapId: 2002,
      version: "1.162.0",
      viewOnly: false,
      mapData: `1.162.0|license|2026-12-18|99|1000|600|2002\r\nsecond-world`
    });
    expect(second.status).toBe("saved");
    const indexWrites = writeCalls.filter(call => call.relativePath === ARCHIVE_INDEX_PATH);
    expect(indexWrites).toHaveLength(2);
    expect(indexWrites[1].expectedSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(indexWrites[1].overwrite).toBeUndefined();

    const loaded = await loadWorldFromNimiPc(first.entry.id);
    expect(loaded.status).toBe("loaded");
    if (loaded.status === "loaded") {
      expect(loaded.entry.name).toBe("Aethelgard");
      expect(loaded.blob.size).toBeGreaterThan(0);
    }

    const removed = await removeWorldFromNimiPc(first.entry.id);
    expect(removed.status).toBe("removed");
    expect(getCachedArchivedWorlds().map(w => w.name)).toEqual(["Sunken Reach"]);
  });

  it("preserves user state and private archive cache on transient nimi:scope-change while aborting in-flight AI", async () => {
    const { assets } = createInMemoryAssets();
    const cancelSpy = vi.fn(async () => undefined);
    let releaseSecond!: () => void;
    const secondWait = new Promise<void>(resolve => {
      releaseSecond = resolve;
    });
    const streamTurn = vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "delta", sequence: "1", traceId: "t-transient", itemIndex: 0, text: "Working lore " };
        await secondWait;
        yield { type: "delta", sequence: "2", traceId: "t-transient", itemIndex: 0, text: "after drop" };
      },
      cancel: () => {
        cancelSpy();
        releaseSecond();
        return Promise.resolve();
      }
    }));

    const scope = makeMockScope({ viewKey: "acct-1", assets, streamTurn });
    const shell = makeMockShell(scope);
    attachNimiShell(shell);
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    await saveWorldToNimiPc({
      name: "Retained Realm",
      seed: "77",
      mapId: 3003,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|77|800|600|3003\r\nactive-world"
    });
    expect(getCachedArchivedWorlds()).toHaveLength(1);

    // Trigger transient disconnect mid-stream
    const outcome = await streamLoreTurn({
      prompt: "Write working lore",
      onDelta: () => {
        shell.dispatchEvent(
          new CustomEvent("nimi:scope-change", {
            detail: { scope: null, viewKey: "acct-1", retained: true, reason: "transient-disconnect" }
          })
        );
      }
    });

    expect(cancelSpy).toHaveBeenCalled();
    expect(outcome).toEqual({ ok: false, cancelled: true, partialText: "Working lore " });
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe("acct-1");
    expect(getCachedArchivedWorlds()).toHaveLength(1);
  });

  it("clears cached private PC archive list only on explicit sign-out or revocation", async () => {
    const { assets } = createInMemoryAssets();
    const scope = makeMockScope({ viewKey: "acct-1", assets });
    const shell = makeMockShell(scope);
    attachNimiShell(shell);
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    await saveWorldToNimiPc({
      name: "Private Realm",
      seed: "77",
      mapId: 3003,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|77|800|600|3003\r\nsecret"
    });
    expect(getCachedArchivedWorlds()).toHaveLength(1);

    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: { scope: null, viewKey: null, retained: false, reason: "signed-out" }
      })
    );
    expect(getCachedArchivedWorlds()).toHaveLength(0);
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
  });

  it("clears private archive cache on cross-account viewKey switch via scope-change and state-change", async () => {
    const { assets: assetsA } = createInMemoryAssets();
    const scopeA = makeMockScope({ viewKey: "acct-alpha", assets: assetsA });
    const shell = makeMockShell(scopeA);
    attachNimiShell(shell);
    setRequireRuntimeOverride(async () => ({ ok: true, scope: scopeA }));

    await saveWorldToNimiPc({
      name: "Alpha Realm",
      seed: "101",
      mapId: 7001,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|101|800|600|7001\r\nalpha"
    });
    expect(getCachedArchivedWorlds()).toHaveLength(1);

    const { assets: assetsB } = createInMemoryAssets();
    const scopeB = makeMockScope({ viewKey: "acct-beta", assets: assetsB });
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: { scope: scopeB, viewKey: "acct-beta", retained: false, reason: "connected" }
      })
    );
    expect(getCachedArchivedWorlds()).toHaveLength(0);
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe("acct-beta");

    setRequireRuntimeOverride(async () => ({ ok: true, scope: scopeB }));
    await saveWorldToNimiPc({
      name: "Beta Realm",
      seed: "202",
      mapId: 7002,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|202|800|600|7002\r\nbeta"
    });
    expect(getCachedArchivedWorlds()).toHaveLength(1);

    // Cross-account viewKey switch announced via nimi:state-change also clears private cache
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            identity: {
              status: "signed-in",
              user: { displayName: "Gamma", handle: "gamma" },
              viewKey: "acct-gamma",
              signal: new AbortController().signal
            },
            runtime: { status: "disconnected" },
            busy: "none",
            issue: null,
            pendingRevocation: false,
            webView: null
          }
        }
      })
    );
    expect(getCachedArchivedWorlds()).toHaveLength(0);
    expect(getNimiSessionState().viewKey).toBe("acct-gamma");
  });

  it("latches revocation once, clears revokedLatch on explicit signed-out, and fires again on future revocation", async () => {
    const clearReasons: string[] = [];
    const unsubscribe = onNimiSessionCleared(reason => clearReasons.push(reason));
    try {
      const { assets } = createInMemoryAssets();
      const scopeA = makeMockScope({ viewKey: "acct-rev-1", assets });
      const shell = makeMockShell(scopeA);
      attachNimiShell(shell);

      // First revocation via state-change pendingRevocation
      shell.dispatchEvent(
        new CustomEvent("nimi:state-change", {
          detail: {
            snapshot: {
              identity: { status: "signed-out" },
              runtime: { status: "disconnected" },
              busy: "none",
              issue: null,
              pendingRevocation: true,
              webView: null
            }
          }
        })
      );
      // Duplicate pendingRevocation state-change does not re-trigger clear
      shell.dispatchEvent(
        new CustomEvent("nimi:state-change", {
          detail: {
            snapshot: {
              identity: { status: "signed-out" },
              runtime: { status: "disconnected" },
              busy: "none",
              issue: null,
              pendingRevocation: true,
              webView: null
            }
          }
        })
      );
      expect(clearReasons).toHaveLength(1);

      // Explicit signed-out resets revokedLatch
      shell.dispatchEvent(
        new CustomEvent("nimi:state-change", {
          detail: {
            snapshot: {
              identity: { status: "signed-out" },
              runtime: { status: "disconnected", reason: "signed-out" },
              busy: "none",
              issue: null,
              pendingRevocation: false,
              webView: null
            }
          }
        })
      );

      // Re-connect and revoke again -> must trigger clear again
      const scopeB = makeMockScope({ viewKey: "acct-rev-2", assets });
      shell.dispatchEvent(
        new CustomEvent("nimi:scope-change", {
          detail: { scope: scopeB, viewKey: "acct-rev-2", retained: false, reason: "connected" }
        })
      );
      shell.dispatchEvent(
        new CustomEvent("nimi:state-change", {
          detail: {
            snapshot: {
              identity: { status: "signed-out" },
              runtime: { status: "disconnected" },
              busy: "none",
              issue: null,
              pendingRevocation: true,
              webView: null
            }
          }
        })
      );
      expect(clearReasons).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });

  it("respects retained flag on nimi:disconnected", async () => {
    const { assets } = createInMemoryAssets();
    const scope = makeMockScope({ viewKey: "acct-disc", assets });
    const shell = makeMockShell(scope);
    attachNimiShell(shell);
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    await saveWorldToNimiPc({
      name: "Disconnect Realm",
      seed: "88",
      mapId: 7003,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|88|800|600|7003\r\ndisc"
    });
    expect(getCachedArchivedWorlds()).toHaveLength(1);

    shell.dispatchEvent(new CustomEvent("nimi:disconnected", { detail: { manual: false, retained: true } }));
    expect(getCachedArchivedWorlds()).toHaveLength(1);
    expect(getNimiSessionState().viewKey).toBe("acct-disc");

    shell.dispatchEvent(new CustomEvent("nimi:disconnected", { detail: { manual: true, retained: false } }));
    expect(getCachedArchivedWorlds()).toHaveLength(0);
    expect(getNimiSessionState().viewKey).toBeNull();
  });

  it("handles SDK isNimiStorageNotFoundError and retries once on precondition conflict", async () => {
    const { assets, store } = createInMemoryAssets();
    // Simulate carrier-neutral APP_STORAGE_ENTRY_NOT_FOUND when archive index does not yet exist
    assets.read.mockImplementationOnce(async () => {
      throw Object.assign(new Error("entry missing"), { reasonCode: "APP_STORAGE_ENTRY_NOT_FOUND" });
    });
    const scope = makeMockScope({ viewKey: "acct-sdk-err", assets });
    const shell = makeMockShell(scope);
    attachNimiShell(shell);
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const listed = await listArchivedWorldsPassive();
    expect(listed).toEqual({ connected: true, viewKey: "acct-sdk-err", entries: [] });

    // Save once, then inject a single APP_STORAGE_CONTENT_CONFLICT on index write to verify retry
    const first = await saveWorldToNimiPc({
      name: "First World",
      seed: "1",
      mapId: 5001,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|1|800|600|5001\r\nfirst"
    });
    expect(first.status).toBe("saved");

    const origWrite = assets.write.getMockImplementation()!;
    let injectedConflict = false;
    assets.write.mockImplementation(async input => {
      if (input.relativePath === ARCHIVE_INDEX_PATH && !injectedConflict) {
        injectedConflict = true;
        throw Object.assign(new Error("content conflict"), { reasonCode: "APP_STORAGE_CONTENT_CONFLICT" });
      }
      return origWrite(input);
    });

    const second = await saveWorldToNimiPc({
      name: "Second World",
      seed: "2",
      mapId: 5002,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|2|800|600|5002\r\nsecond"
    });
    expect(second.status).toBe("saved");
    expect(injectedConflict).toBe(true);

    // If an indexed asset payload is missing on disk (not-found), load returns not-found cleanly
    if (first.status === "saved") {
      store.delete(first.entry.assetPath);
      const missing = await loadWorldFromNimiPc(first.entry.id);
      expect(missing).toEqual({ status: "not-found" });
    }
  });

  it("returns connection-required quietly for Nimi PC archive operations when disconnected", async () => {
    setRequireRuntimeOverride(async () => ({
      ok: false,
      reason: "disconnected",
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true
    }));

    const saveResult = await saveWorldToNimiPc({
      name: "Offline World",
      seed: "5",
      mapId: 6001,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|5|800|600|6001\r\noffline"
    });
    expect(saveResult).toEqual({ status: "connection-required", reason: "disconnected" });

    const loadResult = await loadWorldFromNimiPc("w-6001");
    expect(loadResult).toEqual({ status: "connection-required", reason: "disconnected" });

    const removeResult = await removeWorldFromNimiPc("w-6001");
    expect(removeResult).toEqual({ status: "connection-required", reason: "disconnected" });
  });

  it("fails closed if archived asset payload sha256 mismatches manifest", async () => {
    const { assets, store } = createInMemoryAssets();
    const scope = makeMockScope({ viewKey: "acct-tamper", assets });
    setRequireRuntimeOverride(async () => ({ ok: true, scope }));

    const saved = await saveWorldToNimiPc({
      name: "Checked Realm",
      seed: "11",
      mapId: 4004,
      version: "1.162.0",
      viewOnly: false,
      mapData: "1.162.0|license|2026-12-18|11|800|600|4004\r\nvalid"
    });
    expect(saved.status).toBe("saved");
    if (saved.status !== "saved") return;

    const stored = store.get(saved.entry.assetPath)!;
    stored.bytes = new TextEncoder().encode("corrupted-bytes");

    await expect(loadWorldFromNimiPc(saved.entry.id)).rejects.toThrow(/integrity check failed/i);
  });
});

describe("Nimi AI dialog surfaces", () => {
  it("AiGenerator mounts <nimi-model-pill slot-id='lore'> and removes raw API key inputs", () => {
    AiGenerator.open("Tell me about this map");
    expect(document.querySelector('nimi-model-pill[slot-id="lore"]')).not.toBeNull();
    expect(document.getElementById("aiGeneratorKey")).toBeNull();
    expect(document.getElementById("aiGeneratorModel")).toBeNull();
    AiGenerator.cancelGeneration();
  });

  it("AiArtStudio mounts <nimi-model-pill slot-id='art'> with clean placeholder and map-grounded prompt", () => {
    AiArtStudio.open(undefined, "scene");
    expect(document.querySelector('nimi-model-pill[slot-id="art"]')).not.toBeNull();
    const prompt = document.getElementById("aiArtPrompt") as HTMLTextAreaElement;
    expect(prompt.value.length).toBeGreaterThan(20);
    const placeholder = document.getElementById("aiArtPlaceholder")?.textContent ?? "";
    expect(placeholder).not.toMatch(/optional slot|nimi center/i);
    AiArtStudio.cancelGeneration();
  });

  it("AiGenerator returns quietly on connection-required while preserving existing lore text", async () => {
    setRequireRuntimeOverride(async () => ({
      ok: false,
      reason: "disconnected",
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
      slotId: "lore"
    }));
    AiGenerator.open("Describe Velguard");
    const resultArea = document.getElementById("aiGeneratorResult") as HTMLTextAreaElement;
    resultArea.value = "Existing working lore";

    const genBtn = [...document.querySelectorAll("button")].find(b => b.textContent === "Generate");
    expect(genBtn).toBeDefined();
    genBtn?.click();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(resultArea.value).toBe("Existing working lore");
    expect(document.getElementById("aiGeneratorStatus")?.textContent).toBe("");
    AiGenerator.cancelGeneration();
  });
});
