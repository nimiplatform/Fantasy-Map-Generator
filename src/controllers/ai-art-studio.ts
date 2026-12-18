import type { EntityRef } from "@/model/map-entities";
import { MapEntities } from "@/model/map-entities";
import {
  ART_SLOT_ID,
  type ArtAspectRatio,
  type ArtMode,
  buildArtworkPrompt,
  generateMapArtwork
} from "@/nimi/art-client";
import { onNimiSessionCleared } from "@/nimi/runtime";
import { Dialog } from "@/ui/dialog/dialog";
import { toast } from "@/ui/toasts";
import { downloadFile } from "@/utils/file-utils";
import { t } from "@/utils/i18n";
import { ensureEl, findEl } from "@/utils/node-utils";

const dialogId = "aiArtStudio";

let activeAbort: AbortController | null = null;
let currentTargetRef: EntityRef | undefined;
let previewObjectUrl: string | null = null;
let lastGeneratedBlob: Blob | null = null;
let lastGeneratedFilename = "fantasy-map-art.png";

onNimiSessionCleared(() => {
  cancelGeneration();
  revokePreview();
  if (findEl(dialogId)) updatePreviewUi();
});

function cancelGeneration(): void {
  if (!activeAbort) return;
  activeAbort.abort();
  activeAbort = null;
}

function revokePreview(): void {
  if (previewObjectUrl) {
    URL.revokeObjectURL(previewObjectUrl);
    previewObjectUrl = null;
  }
  lastGeneratedBlob = null;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "world-scene"
  );
}

function open(targetRef?: EntityRef, initialMode?: ArtMode): void {
  cancelGeneration();
  revokePreview();
  currentTargetRef = targetRef;

  const mode: ArtMode = initialMode ?? (targetRef?.type === "state" ? "emblem" : "scene");
  const entityName = targetRef ? MapEntities.getName(targetRef) : options?.map?.lore?.name || t("World");
  const title = targetRef ? t("AI Art Studio: {{name}}", { name: entityName }) : t("AI Scene & Emblem Art");

  renderDialog(mode);
  ensureEl<HTMLTextAreaElement>("aiArtPrompt").value = buildArtworkPrompt(mode, targetRef);

  Dialog.open(dialogId, {
    title,
    width: "min(44em, calc(100vw - 24px))",
    position: { my: "center", at: "center", of: "svg" },
    onClose: () => {
      cancelGeneration();
      revokePreview();
      currentTargetRef = undefined;
      Dialog.destroy(dialogId);
    },
    buttons: [
      {
        label: t("Generate Artwork"),
        onClick: (event: Event) => {
          void toggleGenerate(event.currentTarget as HTMLButtonElement);
        }
      },
      {
        label: t("Download PNG"),
        onClick: () => {
          if (!lastGeneratedBlob) return toast(t("Generate artwork first"), "error");
          downloadFile(lastGeneratedBlob, lastGeneratedFilename);
          toast(t("Artwork downloaded"), "success");
        }
      },
      {
        label: t("Close"),
        onClick: () => {
          Dialog.close(dialogId);
        }
      }
    ]
  });
}

function renderDialog(initialMode: ArtMode): void {
  Dialog.destroy(dialogId);

  const defaultRatio: ArtAspectRatio = initialMode === "emblem" ? "1:1" : initialMode === "plate" ? "4:3" : "16:9";
  const html = /* html */ `<div id="${dialogId}" class="dialog stable">
    <style>
      #aiArtStudio .aiArtLayout { display: flex; flex-direction: column; gap: 0.5em; width: 100%; }
      #aiArtStudio .aiArtToolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6em; }
      #aiArtStudio textarea { width: 100%; box-sizing: border-box; font-family: var(--sans-serif); }
      #aiArtPreviewBox {
        display: flex;
        align-items: center;
        justify-content: center;
        min-height: 16em;
        max-height: 26em;
        border: 1px solid #00000022;
        border-radius: 4px;
        background: #00000008;
        overflow: hidden;
        padding: 0.4em;
      }
      #aiArtPreviewImage { max-width: 100%; max-height: 25em; object-fit: contain; display: none; border-radius: 2px; }
      #aiArtPlaceholder { opacity: 0.65; text-align: center; padding: 1em; }
      #aiArtStatus { font-size: 0.9em; opacity: 0.8; min-height: 1.2em; }
    </style>
    <div class="aiArtLayout">
      <div class="aiArtToolbar">
        <nimi-model-pill slot-id="${ART_SLOT_ID}"></nimi-model-pill>
        <label for="aiArtMode">
          ${t("Style")}:
          <select id="aiArtMode">
            <option value="scene" ${initialMode === "scene" ? "selected" : ""}>${t("Scenic Cityscape / Landscape")}</option>
            <option value="emblem" ${initialMode === "emblem" ? "selected" : ""}>${t("Heraldic Emblem / Crest")}</option>
            <option value="plate" ${initialMode === "plate" ? "selected" : ""}>${t("Cartographic Illustration")}</option>
          </select>
        </label>
        <label for="aiArtRatio">
          ${t("Aspect")}:
          <select id="aiArtRatio">
            <option value="16:9" ${defaultRatio === "16:9" ? "selected" : ""}>16:9</option>
            <option value="1:1" ${defaultRatio === "1:1" ? "selected" : ""}>1:1</option>
            <option value="4:3" ${defaultRatio === "4:3" ? "selected" : ""}>4:3</option>
          </select>
        </label>
        <button id="aiArtRebuildPrompt" type="button" data-tip="${t("Rebuild artwork prompt from live map entity")}">
          ${t("Use map context")}
        </button>
      </div>
      <div id="aiArtPreviewBox">
        <img id="aiArtPreviewImage" alt="${t("Generated fantasy map artwork")}" />
        <span id="aiArtPlaceholder">${t("Generated scene or emblem artwork will appear here. Optional slot: configure an image model in Nimi Center to generate.")}</span>
      </div>
      <textarea id="aiArtPrompt" rows="5" placeholder="${t("Describe the scene, city, or emblem to illustrate")}"></textarea>
      <div id="aiArtStatus" role="status"></div>
    </div>
  </div>`;
  ensureEl("dialogs").insertAdjacentHTML("beforeend", html);

  const modeSelect = ensureEl<HTMLSelectElement>("aiArtMode");
  const ratioSelect = ensureEl<HTMLSelectElement>("aiArtRatio");
  const rebuild = () => {
    const mode = modeSelect.value as ArtMode;
    ensureEl<HTMLTextAreaElement>("aiArtPrompt").value = buildArtworkPrompt(mode, currentTargetRef);
  };
  modeSelect.addEventListener("change", () => {
    const mode = modeSelect.value as ArtMode;
    if (mode === "emblem") ratioSelect.value = "1:1";
    else if (mode === "scene") ratioSelect.value = "16:9";
    else ratioSelect.value = "4:3";
    rebuild();
  });
  ensureEl("aiArtRebuildPrompt").addEventListener("click", rebuild);
}

function updatePreviewUi(): void {
  const img = findEl<HTMLImageElement>("aiArtPreviewImage");
  const placeholder = findEl("aiArtPlaceholder");
  if (!img || !placeholder) return;
  if (previewObjectUrl) {
    img.src = previewObjectUrl;
    img.style.display = "block";
    placeholder.style.display = "none";
  } else {
    img.removeAttribute("src");
    img.style.display = "none";
    placeholder.style.display = "inline";
  }
}

async function toggleGenerate(button: HTMLButtonElement): Promise<void> {
  if (activeAbort) {
    cancelGeneration();
    return;
  }

  const prompt = ensureEl<HTMLTextAreaElement>("aiArtPrompt").value.trim();
  if (!prompt) return toast(t("Please enter an artwork prompt"), "error");

  const aspectRatio = ensureEl<HTMLSelectElement>("aiArtRatio").value as ArtAspectRatio;
  const mode = ensureEl<HTMLSelectElement>("aiArtMode").value as ArtMode;
  const statusEl = ensureEl("aiArtStatus");
  const controller = new AbortController();
  activeAbort = controller;

  const originalLabel = button.textContent || t("Generate Artwork");
  button.textContent = t("Cancel");
  statusEl.textContent = t("Submitting artwork job to Nimi Runtime…");

  try {
    const result = await generateMapArtwork({
      prompt,
      aspectRatio,
      signal: controller.signal,
      onProgress: progress => {
        if (!findEl(dialogId)) return;
        const pct = progress.progressPercent > 0 ? ` (${Math.round(progress.progressPercent)}%)` : "";
        statusEl.textContent = `${t("Artwork status")}: ${progress.status}${pct}`;
      }
    });

    if (!findEl(dialogId)) return;

    if (!result.ok) {
      if ("blocked" in result && result.blocked) {
        statusEl.textContent = t("Connect Nimi PC and select an image model for the “art” slot in Nimi Center.");
        return;
      }
      statusEl.textContent = t("Artwork generation cancelled.");
      return;
    }

    revokePreview();
    const copy = new Uint8Array(result.bytes.byteLength);
    copy.set(result.bytes);
    const blob = new Blob([copy.buffer], { type: result.mimeType });
    lastGeneratedBlob = blob;
    previewObjectUrl = URL.createObjectURL(blob);

    const entityName = currentTargetRef ? MapEntities.getName(currentTargetRef) : options?.map?.lore?.name || "world";
    const ext = result.mimeType.includes("jpeg") ? "jpg" : result.mimeType.includes("webp") ? "webp" : "png";
    lastGeneratedFilename = `${slugify(entityName)}-${mode}.${ext}`;

    updatePreviewUi();
    const dims = result.width && result.height ? ` (${result.width}×${result.height})` : "";
    statusEl.textContent = `${t("Artwork ready")}${dims}.`;
  } catch (error) {
    if (!findEl(dialogId)) return;
    const message = (error instanceof Error && error.message) || String(error) || t("Artwork generation failed");
    statusEl.textContent = message;
    toast(message, "error");
  } finally {
    if (activeAbort === controller) activeAbort = null;
    if (findEl(dialogId)) {
      button.textContent = originalLabel;
      button.disabled = false;
    }
  }
}

export const AiArtStudio = { open, cancelGeneration };
