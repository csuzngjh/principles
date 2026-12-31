import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { createRuntimeProfile, testProviderConnection } from "../../api.js";
import type { ConnectionProbe, ProviderPreset, RedactedRuntimeProfileSummary } from "../../api.js";
import { deriveProfileId, providerDisplayName } from "./provider-presets.js";

type Connection = { provider: string; endpoint: string; api: string; apiKeyEnv: string; override: string };

function connectionOf(profile: RedactedRuntimeProfileSummary, presets: ProviderPreset[]): Connection | undefined {
  const provider = profile.provider;
  const apiKeyEnv = profile.apiKeyEnv;
  if (profile.type !== "pi-ai" || !provider || !apiKeyEnv || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) return undefined;
  const catalogModel = presets.find((preset) => preset.id === provider)?.models.find((model) => model.id === profile.model);
  const override = profile.baseUrl?.trim() ?? "";
  const endpoint = override || catalogModel?.baseUrl;
  const api = override ? "openai-completions" : catalogModel?.api;
  if (!endpoint || !api) return undefined;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return { provider, endpoint, api, apiKeyEnv, override };
}

function sameEndpoint(left: string, right: string): boolean {
  return left.replace(/\/+$/, "") === right.replace(/\/+$/, "");
}

interface AddModelFormProps {
  source: RedactedRuntimeProfileSummary;
  profiles: RedactedRuntimeProfileSummary[];
  presets: ProviderPreset[];
  onPersisted: () => void;
  onClose: () => void;
}

const inputClass = "bg-surface border border-line-2 rounded-[3px] px-[12px] py-[8px] text-caption text-ink focus:outline-none focus:border-gov disabled:opacity-50 w-full font-mono";

export function AddModelForm({ source, profiles, presets, onPersisted, onClose }: AddModelFormProps) {
  const { t } = useTranslation();
  const connection = connectionOf(source, presets);
  const catalog = presets.find((preset) => preset.id === source.provider)?.models ?? [];
  // With no explicit override, different catalog models can use different APIs
  // or addresses. Model-only creation must not silently switch either one.
  const choices = connection === undefined ? [] : catalog.filter((model) =>
    connection.override !== "" || (model.api === connection.api && sameEndpoint(model.baseUrl, connection.endpoint)));
  const [manual, setManual] = useState(choices.length === 0);
  const [model, setModel] = useState("");
  const [pending, setPending] = useState<"save" | "test" | null>(null);
  const busy = pending !== null;
  const [persisted, setPersisted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<ConnectionProbe | null>(null);
  const requestInFlight = useRef(false);

  const modelId = model.trim();
  const knownModel = catalog.find((item) => item.id === modelId);
  // resolveModel only accepts registered model IDs without an override. A
  // custom name may reuse the source's exact endpoint only when the existing
  // API is already OpenAI-compatible; never convert Anthropic/Gemini formats.
  const baseUrl = connection?.override || (knownModel === undefined && connection?.api === "openai-completions" ? connection.endpoint : "");
  const duplicate = connection !== undefined && profiles.some((profile) => {
    const other = connectionOf(profile, presets);
    return profile.model === modelId && other?.provider === connection.provider
      && other.apiKeyEnv === connection.apiKeyEnv && other.api === connection.api
      && sameEndpoint(other.endpoint, connection.endpoint);
  });

  const validate = () => {
    if (!connection) return t("pages.controlCenter.profiles.addModelInvalidSource");
    if (!modelId) return t("pages.controlCenter.profiles.validationModelRequired");
    if (!connection.override && knownModel && !choices.includes(knownModel)) return t("pages.controlCenter.profiles.addModelDifferentConnection");
    if (!connection.override && !knownModel && !baseUrl) return t("pages.controlCenter.profiles.addModelUnsupportedManual");
    if (!persisted && duplicate) return t("pages.controlCenter.profiles.addModelDuplicate");
    return null;
  };

  const submit = async (test: boolean) => {
    if (requestInFlight.current || (!test && persisted)) return;
    const validationError = validate();
    if (validationError !== null || !connection) {
      setError(validationError ?? t("pages.controlCenter.profiles.addModelInvalidSource"));
      return;
    }
    requestInFlight.current = true;
    setPending(test ? "test" : "save");
    setError(null);
    setProbe(null);
    const input = {
      provider: connection.provider, model: modelId, apiKeyEnv: connection.apiKeyEnv,
      ...(baseUrl ? { baseUrl } : {}),
    };
    try {
      if (test) {
        const result = await testProviderConnection(input);
        if (!result.success) setError(result.error);
        else setProbe(result.data);
      } else {
        const result = await createRuntimeProfile(deriveProfileId(connection.provider, profiles.map((profile) => profile.id)), {
          ...input, type: "pi-ai",
        });
        if (!result.success) setError(result.error);
        else {
          setPersisted(true);
          toast.success(t("pages.controlCenter.profiles.addModelSuccess"));
          onPersisted();
        }
      }
    } catch {
      setError(t("pages.controlCenter.profiles.operationFailed"));
    } finally {
      requestInFlight.current = false;
      setPending(null);
    }
  };

  return (
    <form className="bg-panel border border-line rounded-[6px] px-[16px] py-[16px]"
      onSubmit={(event: FormEvent) => { event.preventDefault(); void submit(false); }}>
      <div className="flex items-start justify-between gap-3 mb-4">
        <div className="min-w-0">
          <h4 className="text-subtitle font-semibold text-ink">{t("pages.controlCenter.profiles.addModelTitle", { provider: providerDisplayName(source.provider ?? "") })}</h4>
          <p className="text-caption text-ink-3 mt-[4px]">{t("pages.controlCenter.profiles.addModelSource", { id: source.id })}</p>
        </div>
        <button type="button" onClick={onClose} disabled={busy} className="text-caption text-ink-4 hover:text-ink-2">{t("pages.controlCenter.profiles.closeButton")}</button>
      </div>
      {connection ? (
        <>
          <div className="bg-paper-2 border border-line-2 rounded-[4px] px-[12px] py-[8px] text-caption text-ink-3 mb-4 break-all">
            <p>{t("pages.controlCenter.profiles.fieldBaseUrl")}: <span className="font-mono">{connection.endpoint}</span></p>
            <p>{t("pages.controlCenter.profiles.fieldApiFormat")}: <span className="font-mono">{connection.api}</span></p>
            <p>{t("pages.controlCenter.profiles.fieldApiKeyEnv")}: <span className="font-mono">{connection.apiKeyEnv}</span></p>
            <p className="mt-[4px] text-ink-4">{t("pages.controlCenter.profiles.addModelInherited")}</p>
          </div>
          <label htmlFor="add-model-id" className="block text-caption font-medium text-ink mb-[4px]">{t("pages.controlCenter.profiles.fieldModel")}</label>
          {manual ? (
            <input id="add-model-id" className={inputClass} value={model} disabled={busy || persisted} autoComplete="off" spellCheck={false}
              placeholder={t("pages.controlCenter.profiles.fieldModelPlaceholder")} onChange={(event) => { setModel(event.target.value); setError(null); setProbe(null); }} />
          ) : (
            <select id="add-model-id" className={inputClass} value={model} disabled={busy || persisted}
              onChange={(event) => { setModel(event.target.value); setError(null); setProbe(null); }}>
              <option value="">{t("pages.controlCenter.profiles.fieldModelPlaceholder")}</option>
              {choices.map((item) => <option key={item.id} value={item.id}>{item.name} ({item.id})</option>)}
            </select>
          )}
          {choices.length > 0 && (
            <label className="inline-flex items-center gap-[8px] mt-[8px] text-caption text-ink-3">
              <input type="checkbox" checked={manual} disabled={busy || persisted}
                onChange={(event) => { setManual(event.target.checked); setModel(""); setError(null); setProbe(null); }} />
              {t("pages.controlCenter.profiles.manualModelToggle")}
            </label>
          )}
          {error && <p role="alert" className="mt-3 text-caption text-danger">{error}</p>}
          {probe && (
            <div role="status" className="mt-3 border border-line rounded-[4px] px-[12px] py-[8px] text-caption">
              {t(`pages.controlCenter.profiles.probeKind.${probe.kind}`)} · {probe.latencyMs}ms
              <p className="text-ink-3">{probe.message}</p>
              {probe.nextAction && <p className="text-ink-4">{probe.nextAction}</p>}
            </div>
          )}
          {persisted && <p role="status" className="mt-3 text-caption text-green">{t("pages.controlCenter.profiles.addModelSuccess")}</p>}
          <div className="mt-4 flex flex-wrap items-center gap-[8px]">
            <button type="submit" disabled={busy || persisted} className="border border-gov bg-gov text-paper rounded-[3px] px-[16px] py-[8px] text-caption font-medium disabled:opacity-50">
              {pending === "save" ? t("pages.controlCenter.profiles.saving") : t("pages.controlCenter.profiles.addModelButton")}
            </button>
            <button type="button" disabled={busy} onClick={() => void submit(true)} className="border border-line bg-surface text-ink-3 rounded-[3px] px-[16px] py-[8px] text-caption disabled:opacity-50">
              {pending === "test" ? t("pages.controlCenter.profiles.testing") : t("pages.controlCenter.profiles.testConnection")}
            </button>
          </div>
        </>
      ) : <p role="alert" className="text-caption text-danger">{t("pages.controlCenter.profiles.addModelInvalidSource")}</p>}
    </form>
  );
}
