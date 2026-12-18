import type { EntityRef } from "@/model/map-entities";
import { MapEntities } from "@/model/map-entities";
import { Notes } from "@/model/story/notes";
import { buildGroundedLorePrompt, LORE_SLOT_ID, type LorePresetId, streamLoreTurn } from "@/nimi/lore-client";
import { onNimiSessionCleared, registerActiveNimiOperation } from "@/nimi/runtime";
import { Dialog } from "@/ui/dialog/dialog";
import { toast } from "@/ui/toasts";
import { t } from "@/utils/i18n";
import { ensureEl, findEl } from "@/utils/node-utils";

export interface AiGeneratorOpenOptions {
  readonly targetRef?: EntityRef;
  readonly preset?: LorePresetId;
  readonly title?: string;
}

const PRESET_OPTIONS: readonly { id: LorePresetId; label: string }[] = [
  { id: "world-history", label: "World Overview & History" },
  { id: "entity-lore", label: "Selected Entity Lore" },
  { id: "diplomatic-brief", label: "Diplomatic & Geopolitical Brief" },
  { id: "city-guide", label: "Settlement / City Guide" },
  { id: "npcs-hooks", label: "Notable NPCs & Adventure Hooks" }
];

let activeAbort: AbortController | null = null;
let currentTargetRef: EntityRef | undefined;

onNimiSessionCleared(() => {
  cancelGeneration();
});

function cancelGeneration(): void {
  if (!activeAbort) return;
  activeAbort.abort();
  activeAbort = null;
}

function open(defaultPrompt = "", onApply?: (result: string) => void, openOptions: AiGeneratorOpenOptions = {}): void {
  cancelGeneration();
  currentTargetRef = openOptions.targetRef;
  const initialPreset: LorePresetId = openOptions.preset ?? (openOptions.targetRef ? "entity-lore" : "world-history");

  renderDialog(Boolean(onApply));
  setInitialValues(defaultPrompt, initialPreset);

  const entityName = openOptions.targetRef ? MapEntities.getName(openOptions.targetRef) : "";
  const dialogTitle =
    openOptions.title ||
    (entityName ? t("AI Worldbuilder: {{name}}", { name: entityName }) : t("AI Worldbuilder & Lore"));

  const applyHandler = onApply
    ? () => {
        const result = ensureEl<HTMLTextAreaElement>("aiGeneratorResult").value.trim();
        if (!result) return toast(t("No result to apply"), "error");
        onApply(result);
        Dialog.close("aiGenerator");
      }
    : openOptions.targetRef
      ? () => {
          const result = ensureEl<HTMLTextAreaElement>("aiGeneratorResult").value.trim();
          if (!result) return toast(t("No result to apply"), "error");
          const html = textToNoteHtml(result);
          const existing = Notes.get(openOptions.targetRef!);
          Notes.set(openOptions.targetRef!, existing ? `${existing}\n${html}` : html);
          toast(
            t("Lore appended to {{name}} note", { name: entityName || MapEntities.key(openOptions.targetRef!) }),
            "success"
          );
          Dialog.close("aiGenerator");
        }
      : undefined;

  const buttons = [
    {
      label: t("Generate"),
      onClick: (event: Event) => {
        void toggleGenerate(event.currentTarget as HTMLButtonElement);
      }
    },
    ...(applyHandler
      ? [
          {
            label: onApply ? t("Apply") : t("Save to Note"),
            onClick: applyHandler
          }
        ]
      : []),
    {
      label: t("Copy"),
      onClick: () => {
        const result = ensureEl<HTMLTextAreaElement>("aiGeneratorResult").value.trim();
        if (!result) return toast(t("No result to copy"), "error");
        void navigator.clipboard
          ?.writeText(result)
          .then(() => toast(t("Copied to clipboard"), "success"))
          .catch(() => toast(t("Could not copy to clipboard"), "error"));
      }
    },
    {
      label: t("Close"),
      onClick: () => {
        Dialog.close("aiGenerator");
      }
    }
  ];

  Dialog.open("aiGenerator", {
    title: dialogTitle,
    width: "min(44em, calc(100vw - 24px))",
    position: { my: "center", at: "center", of: "svg" },
    onClose: () => {
      cancelGeneration();
      currentTargetRef = undefined;
      Dialog.destroy("aiGenerator");
    },
    buttons
  });
}

function renderDialog(hasExplicitCallback: boolean): void {
  Dialog.destroy("aiGenerator");
  void hasExplicitCallback;

  const presetItems = PRESET_OPTIONS.filter(item => item.id !== "entity-lore" || Boolean(currentTargetRef))
    .map(item => `<option value="${item.id}">${t(item.label)}</option>`)
    .join("");

  const html = /* html */ `<div id="aiGenerator" class="dialog stable">
    <style>
      #aiGenerator .aiGenColumn { display: flex; flex-direction: column; gap: 0.45em; width: 100%; }
      #aiGenerator .aiGenToolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6em; }
      #aiGenerator .aiGenToolbar select { max-width: 18em; }
      #aiGenerator .aiGenStatus { font-size: 0.9em; opacity: 0.75; min-height: 1.2em; }
      #aiGenerator textarea { width: 100%; box-sizing: border-box; font-family: var(--sans-serif); }
    </style>
    <div class="aiGenColumn">
      <div class="aiGenToolbar">
        <nimi-model-pill slot-id="${LORE_SLOT_ID}"></nimi-model-pill>
        <label for="aiGeneratorPreset">
          ${t("Preset")}:
          <select id="aiGeneratorPreset">${presetItems}</select>
        </label>
        <button id="aiGeneratorRefreshPrompt" type="button" data-tip="${t("Rebuild grounded prompt from live map data")}">
          ${t("Use live map context")}
        </button>
        <label
          for="aiGeneratorTemperature"
          data-tip="${t("Temperature controls response randomness; higher values mean more creativity, lower values mean more predictability")}"
        >
          ${t("Temperature")}:
          <input id="aiGeneratorTemperature" type="number" min="0" max="2" step="0.1" style="width: 4.2em" />
        </label>
      </div>
      <textarea
        id="aiGeneratorResult"
        placeholder="${t("Generated worldbuilding lore will stream here")}"
        cols="48"
        rows="12"
      ></textarea>
      <textarea
        id="aiGeneratorPrompt"
        placeholder="${t("Type or customize your map-grounded prompt here")}"
        cols="48"
        rows="6"
      ></textarea>
      <div id="aiGeneratorStatus" class="aiGenStatus" role="status"></div>
    </div>
  </div>`;
  ensureEl("dialogs").insertAdjacentHTML("beforeend", html);

  const presetSelect = ensureEl<HTMLSelectElement>("aiGeneratorPreset");
  const refreshPrompt = () => {
    const preset = presetSelect.value as LorePresetId;
    ensureEl<HTMLTextAreaElement>("aiGeneratorPrompt").value = buildGroundedLorePrompt(preset, currentTargetRef);
  };
  presetSelect.addEventListener("change", refreshPrompt);
  ensureEl("aiGeneratorRefreshPrompt").addEventListener("click", refreshPrompt);
}

function setInitialValues(defaultPrompt: string, initialPreset: LorePresetId): void {
  ensureEl<HTMLTextAreaElement>("aiGeneratorResult").value = "";
  const presetSelect = ensureEl<HTMLSelectElement>("aiGeneratorPreset");
  presetSelect.value = initialPreset;
  const resolvedPrompt = defaultPrompt.trim()
    ? defaultPrompt
    : buildGroundedLorePrompt(initialPreset, currentTargetRef);
  ensureEl<HTMLTextAreaElement>("aiGeneratorPrompt").value = resolvedPrompt;

  const savedTemp = Number(localStorage.getItem("fmg-ai-temperature"));
  const clampedTemp = Number.isFinite(savedTemp) ? Math.max(0, Math.min(2, savedTemp)) : 0.8;
  ensureEl<HTMLInputElement>("aiGeneratorTemperature").value = String(clampedTemp);
  ensureEl("aiGeneratorStatus").textContent = "";
}

async function toggleGenerate(button: HTMLButtonElement): Promise<void> {
  if (activeAbort) {
    cancelGeneration();
    return;
  }

  const prompt = ensureEl<HTMLTextAreaElement>("aiGeneratorPrompt").value.trim();
  if (!prompt) return toast(t("Please enter a prompt"), "error");

  const temperature = ensureEl<HTMLInputElement>("aiGeneratorTemperature").valueAsNumber;
  if (Number.isNaN(temperature) || temperature < 0 || temperature > 2) {
    return toast(t("Temperature must be between 0 and 2"), "error");
  }
  localStorage.setItem("fmg-ai-temperature", String(temperature));

  const resultArea = ensureEl<HTMLTextAreaElement>("aiGeneratorResult");
  const statusEl = ensureEl("aiGeneratorStatus");
  const controller = new AbortController();
  activeAbort = controller;

  const originalLabel = button.textContent || t("Generate");
  button.textContent = t("Stop");
  statusEl.textContent = t("Generating…");
  let clearedPrevious = false;
  const unregisterOp = registerActiveNimiOperation(() => controller.abort());

  try {
    const outcome = await streamLoreTurn({
      prompt,
      temperature,
      feature: "AI Worldbuilder & Lore",
      signal: controller.signal,
      onDelta: delta => {
        if (!findEl("aiGeneratorResult")) return;
        if (!clearedPrevious) {
          resultArea.value = "";
          clearedPrevious = true;
        }
        if (statusEl.textContent !== t("Streaming lore…")) {
          statusEl.textContent = t("Streaming lore…");
        }
        resultArea.value += delta;
        resultArea.scrollTop = resultArea.scrollHeight;
      }
    });

    if (!findEl("aiGenerator")) return;

    if (!outcome.ok) {
      if ("blocked" in outcome) {
        statusEl.textContent = "";
        return;
      }
      statusEl.textContent = outcome.partialText
        ? t("Generation stopped (partial text kept).")
        : t("Generation stopped.");
      return;
    }

    statusEl.textContent = t("Completed.");
  } catch (error) {
    if (!findEl("aiGenerator")) return;
    const message = (error instanceof Error && error.message) || String(error) || t("Failed to generate text");
    statusEl.textContent = message;
    toast(message, "error");
  } finally {
    unregisterOp();
    if (activeAbort === controller) activeAbort = null;
    if (findEl("aiGenerator")) {
      button.textContent = originalLabel;
      button.disabled = false;
    }
  }
}

function textToNoteHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map(paragraph => paragraph.trim())
    .filter(Boolean)
    .map(
      paragraph =>
        `<p>${paragraph.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")}</p>`
    )
    .join("");
}

export const AiGenerator = { open, cancelGeneration };
