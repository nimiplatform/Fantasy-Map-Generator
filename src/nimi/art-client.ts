import type { NimiAIConfigSnapshot, NimiImageCapabilityProfile } from "@nimiplatform/sdk/ai";
import type {
  NimiLocalAppImageGenerateSpec,
  NimiLocalAppScenarioArtifact,
  NimiLocalAppScenarioJob
} from "@nimiplatform/sdk/app";
import type { EntityRef } from "@/model/map-entities";
import { buildLiveMapSummary, describeEntityForPrompt } from "./lore-client";
import {
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  NimiConnectionRequiredError,
  registerActiveNimiOperation
} from "./runtime";

export const ART_SLOT_ID = "art";

export type ArtMode = "scene" | "emblem" | "plate";
export type ArtAspectRatio = "16:9" | "1:1" | "4:3";

export interface ArtworkProgress {
  readonly status: NimiLocalAppScenarioJob["status"];
  readonly progressPercent: number;
  readonly currentStep: number;
  readonly totalSteps: number;
}

export interface GenerateArtworkInput {
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly aspectRatio?: ArtAspectRatio;
  readonly style?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ArtworkProgress) => void;
}

export type GenerateArtworkResult =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly mimeType: string;
      readonly width: number;
      readonly height: number;
      readonly jobId: string;
      readonly artifactId: string;
    }
  | {
      readonly ok: false;
      readonly blocked: true;
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly cancelled: true;
    };

const TERMINAL_JOB_STATUSES = new Set<NimiLocalAppScenarioJob["status"]>([
  "completed",
  "failed",
  "canceled",
  "timeout"
]);

const ASPECT_RATIO_ALIGNED_SIZES: Readonly<Record<string, string>> = {
  "16:9": "1344x768",
  "1:1": "1024x1024",
  "4:3": "1152x896",
  "3:4": "896x1152",
  "9:16": "768x1344"
};

interface ResolvedImageCapability {
  readonly imageCaps: NimiImageCapabilityProfile | null;
  readonly isLocal: boolean;
}

function resolveImageCapability(snapshot: NimiAIConfigSnapshot | null | undefined): ResolvedImageCapability {
  const selection =
    snapshot?.effectiveSelections?.find(s => s.capabilityContract === "image.generate") ??
    snapshot?.effectiveSelections?.[0];
  if (!selection) {
    return { imageCaps: null, isLocal: false };
  }
  const profile =
    selection.capabilityProfile ??
    (selection.resource?.oneofKind === "local"
      ? selection.resource.local.capabilityProfile
      : selection.resource?.oneofKind === "cloud"
        ? selection.resource.cloud.target.capabilityProfile
        : selection.resource?.oneofKind === "external"
          ? selection.resource.external.target.capabilityProfile
          : undefined);
  return {
    imageCaps: profile?.detail?.oneofKind === "image" ? profile.detail.image : null,
    isLocal: selection.resource?.oneofKind === "local"
  };
}

function parseAspectRatio(ratio: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(ratio);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? width / height : null;
}

function selectClosestAspectRatio(requestedRatio: string, supportedAspectRatios: readonly string[]): string {
  if (supportedAspectRatios.includes(requestedRatio)) {
    return requestedRatio;
  }
  const target = parseAspectRatio(requestedRatio);
  if (target === null) {
    return supportedAspectRatios[0] ?? "";
  }
  let best = supportedAspectRatios[0] ?? "";
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const candidate of supportedAspectRatios) {
    const candidateRatio = parseAspectRatio(candidate);
    if (candidateRatio === null) continue;
    const diff = Math.abs(Math.log(candidateRatio / target));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate;
    }
  }
  return best;
}

function selectClosestPixelSize(
  requestedRatio: string,
  supportedSizes: readonly string[] | undefined,
  isLocal: boolean
): string {
  const target = parseAspectRatio(requestedRatio) ?? 16 / 9;
  const preferredArea = 1024 * 1024;
  let bestSize: string | null = null;
  let bestRatioDiff = Number.POSITIVE_INFINITY;
  let bestAreaDiff = Number.POSITIVE_INFINITY;

  for (const raw of supportedSizes ?? []) {
    const match = /^(\d+)x(\d+)$/i.exec(raw.trim());
    if (!match) continue;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width <= 0 || height <= 0) continue;
    const ratioDiff = Math.abs(Math.log(width / height / target));
    const areaDiff = Math.abs(width * height - preferredArea);
    if (ratioDiff < bestRatioDiff - 1e-9 || (Math.abs(ratioDiff - bestRatioDiff) <= 1e-9 && areaDiff < bestAreaDiff)) {
      bestRatioDiff = ratioDiff;
      bestAreaDiff = areaDiff;
      bestSize = `${width}x${height}`;
    }
  }

  if (bestSize) return bestSize;
  const hasNonEmptySizes = (supportedSizes ?? []).some(s => s.trim().length > 0);
  if (!hasNonEmptySizes || isLocal) {
    return ASPECT_RATIO_ALIGNED_SIZES[requestedRatio] ?? "1024x1024";
  }
  return "";
}

function resolveImageGeometry(
  requestedAspectRatio: string | undefined,
  capability: ResolvedImageCapability
): { readonly size: string; readonly aspectRatio: string } {
  const requestedRatio = (requestedAspectRatio ?? "16:9").trim() || "16:9";
  const supportedAspectRatios = (capability.imageCaps?.supportedAspectRatios ?? []).map(r => r.trim()).filter(Boolean);

  if (supportedAspectRatios.length > 0) {
    return {
      size: "",
      aspectRatio: selectClosestAspectRatio(requestedRatio, supportedAspectRatios)
    };
  }

  if (capability.imageCaps || capability.isLocal) {
    return {
      size: selectClosestPixelSize(requestedRatio, capability.imageCaps?.supportedSizes, capability.isLocal),
      aspectRatio: ""
    };
  }

  return { size: "", aspectRatio: "" };
}

function foldStyleIntoPrompt(prompt: string, style?: string): string {
  const trimmedStyle = (style ?? "").trim();
  if (!trimmedStyle) return prompt;
  if (prompt.toLowerCase().includes(trimmedStyle.toLowerCase())) return prompt;
  return `${prompt}\nStyle: ${trimmedStyle}`;
}

function buildArtworkGenerateSpec(
  prompt: string,
  input: GenerateArtworkInput,
  capability: ResolvedImageCapability
): NimiLocalAppImageGenerateSpec {
  const { size, aspectRatio } = resolveImageGeometry(input.aspectRatio, capability);
  const trimmedNegativePrompt = (input.negativePrompt ?? "").trim();
  const negativePrompt = capability.imageCaps?.supportsNegativePrompt === false ? "" : trimmedNegativePrompt;
  const supportedFormats = (capability.imageCaps?.supportedOutputFormats ?? [])
    .map(f => f.trim().toLowerCase())
    .filter(Boolean);
  const outputFormat: NimiLocalAppImageGenerateSpec["outputFormat"] =
    supportedFormats.length > 0 && !supportedFormats.includes("png") ? "" : "png";

  return {
    type: "image-generate",
    prompt: foldStyleIntoPrompt(prompt, input.style),
    negativePrompt,
    n: 1,
    size,
    aspectRatio,
    quality: "",
    style: "",
    outputFormat
  };
}

function makeSubmissionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `fmg-art-${crypto.randomUUID()}`;
  }
  return `fmg-art-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export async function generateMapArtwork(input: GenerateArtworkInput): Promise<GenerateArtworkResult> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("Please enter an artwork prompt");

  const feature = "AI Scene & Emblem Art";
  const guard = await guardNimiRuntime({
    feature,
    action: "ai",
    slotId: ART_SLOT_ID
  });

  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return { ok: false, blocked: true, reason: guard.reason };
    }
    throw new NimiConnectionRequiredError(guard, feature);
  }

  const scope = guard.scope;
  if (scope.signal.aborted || input.signal?.aborted) {
    return { ok: false, cancelled: true };
  }

  let cancelled = false;
  let activeJobId: string | null = null;
  let cancelSub: (() => Promise<void>) | null = null;

  const triggerCancel = () => {
    if (cancelled) return;
    cancelled = true;
    void cancelSub?.().catch(() => undefined);
    if (activeJobId && !scope.signal.aborted) {
      void scope.client.ai.scenarioJobs.cancel(activeJobId, "user_cancelled").catch(() => undefined);
    }
  };

  const unregister = registerActiveNimiOperation(triggerCancel);
  const onScopeAbort = () => triggerCancel();
  const onCallerAbort = () => triggerCancel();
  scope.signal.addEventListener("abort", onScopeAbort, { once: true });
  input.signal?.addEventListener("abort", onCallerAbort, { once: true });

  const report = (job: NimiLocalAppScenarioJob) => {
    input.onProgress?.({
      status: job.status,
      progressPercent: job.progressPercent,
      currentStep: job.progressCurrentStep,
      totalSteps: job.progressTotalSteps
    });
  };

  try {
    let capability: ResolvedImageCapability = { imageCaps: null, isLocal: false };
    if (typeof scope.client.aiConfig?.get === "function") {
      try {
        const snapshot = await scope.client.aiConfig.get({ slotId: ART_SLOT_ID });
        capability = resolveImageCapability(snapshot);
      } catch {
        // Best-effort profile lookup; fall back to conservative empty optional fields.
      }
    }

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true };
    }

    const spec = buildArtworkGenerateSpec(prompt, input, capability);
    const submitted = await scope.client.ai.scenarioJobs.submit(spec, {
      selection: { slotId: ART_SLOT_ID },
      clientSubmissionId: makeSubmissionId()
    });
    let job = submitted.job;
    activeJobId = job.jobId;
    report(job);

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      triggerCancel();
      return { ok: false, cancelled: true };
    }

    if (!TERMINAL_JOB_STATUSES.has(job.status)) {
      const subscription = await scope.client.ai.scenarioJobs.subscribe(job.jobId);
      cancelSub = () => subscription.cancel();
      try {
        for await (const event of subscription) {
          if (cancelled || input.signal?.aborted || scope.signal.aborted) {
            await subscription.cancel().catch(() => undefined);
            return { ok: false, cancelled: true };
          }
          job = event.job;
          report(job);
          if (TERMINAL_JOB_STATUSES.has(job.status)) break;
        }
      } finally {
        await subscription.cancel().catch(() => undefined);
      }

      if (!TERMINAL_JOB_STATUSES.has(job.status) && !cancelled) {
        const latest = await scope.client.ai.scenarioJobs.get(job.jobId);
        job = latest.job;
        report(job);
      }
    }

    if (cancelled || job.status === "canceled") {
      return { ok: false, cancelled: true };
    }
    if (job.status !== "completed") {
      throw new Error(
        job.reasonDetail || `Artwork generation ended with status: ${job.status} (${job.reasonCode || "unknown"})`
      );
    }

    let primary: NimiLocalAppScenarioArtifact | undefined =
      job.artifacts.find((a: NimiLocalAppScenarioArtifact) => a.artifactRole === "primary") ?? job.artifacts[0];
    if (!primary) {
      const refreshed = await scope.client.ai.scenarioJobs.get(job.jobId);
      primary =
        refreshed.job.artifacts.find((a: NimiLocalAppScenarioArtifact) => a.artifactRole === "primary") ??
        refreshed.job.artifacts[0];
    }
    if (!primary) {
      throw new Error("Artwork job completed without returning an image artifact.");
    }

    let bytes = primary.bytes;
    let mimeType = primary.mimeType || "image/png";
    if (!bytes || bytes.byteLength === 0) {
      const read = await scope.client.ai.artifacts.read(primary.artifactId);
      bytes = read.bytes;
      mimeType = read.mimeType || mimeType;
    }

    return {
      ok: true,
      bytes,
      mimeType,
      width: primary.width,
      height: primary.height,
      jobId: job.jobId,
      artifactId: primary.artifactId
    };
  } catch (error) {
    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return { ok: false, cancelled: true };
    }
    throw error;
  } finally {
    unregister();
    scope.signal.removeEventListener("abort", onScopeAbort);
    input.signal?.removeEventListener("abort", onCallerAbort);
  }
}

export function buildArtworkPrompt(mode: ArtMode, targetRef?: EntityRef): string {
  const subject = targetRef ? describeEntityForPrompt(targetRef) : buildLiveMapSummary();

  if (mode === "emblem") {
    let heraldryHint = "";
    if (targetRef && typeof pack !== "undefined" && pack) {
      const entity =
        targetRef.type === "state"
          ? pack.states[targetRef.id]
          : targetRef.type === "burg"
            ? pack.burgs[targetRef.id]
            : undefined;
      const coa = entity && typeof entity !== "number" ? entity.coa : undefined;
      if (coa && "t1" in coa) {
        const charges = (coa.charges ?? []).map(c => c.charge).filter(Boolean);
        const parts = [
          coa.shield ? `shield shape: ${coa.shield}` : "",
          coa.t1 ? `primary tincture: ${coa.t1}` : "",
          coa.division?.division ? `division: ${coa.division.division}` : "",
          charges.length ? `charges: ${charges.join(", ")}` : ""
        ].filter(Boolean);
        if (parts.length) heraldryHint = `\nHeraldry clues: ${parts.join("; ")}.`;
      }
    }
    return `Ornate medieval fantasy heraldic coat of arms emblem crest on aged parchment background, crisp ink linework, gold leaf accents, rich heraldic colors, centered composition, no text labels.\n\nSubject:\n${subject}${heraldryHint}`;
  }

  if (mode === "plate") {
    return `Hand-drawn antique fantasy cartographic plate and regional vignette illustration, engraved copperplate ink and watercolor wash on warm parchment, compass details, atmospheric landscape, no readable UI text.\n\nSubject:\n${subject}`;
  }

  return `Atmospheric painterly fantasy landscape and scenic cityscape illustration, golden-hour lighting, rich architectural and geographic detail faithful to the biome and culture, wide cinematic view, no text or watermarks.\n\nSubject:\n${subject}`;
}
