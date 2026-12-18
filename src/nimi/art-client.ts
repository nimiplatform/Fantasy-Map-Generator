import type {
  NimiLocalAppImageGenerateSpec,
  NimiLocalAppScenarioArtifact,
  NimiLocalAppScenarioJob
} from "@nimiplatform/sdk/app";
import type { EntityRef } from "@/model/map-entities";
import { describeEntityForPrompt, buildLiveMapSummary } from "./lore-client";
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

  const spec: NimiLocalAppImageGenerateSpec = {
    type: "image-generate",
    prompt,
    negativePrompt: (input.negativePrompt ?? "").trim(),
    n: 1,
    size: "",
    aspectRatio: input.aspectRatio ?? "16:9",
    quality: "",
    style: (input.style ?? "").trim(),
    outputFormat: "png"
  };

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
