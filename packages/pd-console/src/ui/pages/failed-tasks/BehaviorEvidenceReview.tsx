import { useState } from "react";
import { request } from "../../api.js";

interface Example { id: number; classes: string[]; tool: string; at: string; result: string }
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validate(value: unknown) {
  if (!record(value) || typeof value.revision !== "number" || !Number.isSafeInteger(value.revision)
    || !Array.isArray(value.examples) || !value.examples.every((item: unknown): item is Example =>
      record(item) && typeof item.id === "number" && Number.isSafeInteger(item.id) && typeof item.tool === "string"
      && Array.isArray(item.classes) && item.classes.every((key: unknown) => key === 'vcs_commit' || key === 'vcs_publish' || key === 'vcs_rewrite')
      && typeof item.at === "string" && typeof item.result === "string")) return null;
  return { revision: value.revision, examples: value.examples };
}

export function BehaviorEvidenceReview({ taskId, t }: { taskId: string; t: (key: string) => string }) {
  const text = (key: string) => t("pages.failedTasks.behaviorEvidence." + key);
  const [data, setData] = useState<ReturnType<typeof validate>>(null);
  const [negative, setNegative] = useState<number>();
  const [positives, setPositives] = useState<number[]>([]);
  const [outcome, setOutcome] = useState("");
  const [digest, setDigest] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [done, setDone] = useState(false);
  const url = "/api/failed-tasks/" + encodeURIComponent(taskId) + "/evidence";
  function reset() {
    setDigest(undefined);
    setNegative(undefined);
    setPositives([]);
    setOutcome("");
    setMessage("");
  }
  async function load() {
    reset();
    setData(null);
    setBusy(true);
    const result = await request(url, undefined, validate);
    setBusy(false);
    if (result.success) setData(result.data);
    else setMessage(text("error") + " " + result.error);
  }
  async function submit(action: "preview" | "attach" | "resume") {
    if (!data) return;
    setBusy(true);
    const response = await request(url, {
      method: "POST",
      body: JSON.stringify({ action, revision: data.revision, confirm: action !== "preview",
        ...(action === "resume" ? {} : { negative, positives, outcome, digest }) }),
    });
    setBusy(false);
    if (!response.success || !record(response.data)) {
      setDigest(undefined);
      setMessage(text("error") + (response.success ? "" : " " + response.error));
      return;
    }
    const result = response.data;
    if (result.status === "dry_run" && typeof result.digest === "string") {
      setDigest(result.digest);
      setMessage(text("verified"));
    } else if (result.status === "attached" && typeof result.revision === "number") {
      reset();
      setData({ ...data, revision: result.revision });
      setMessage(text("attached"));
    } else if (result.status === "resumed") {
      setMessage(text("resumed"));
      setDone(true);
    } else setMessage(text("error"));
  }
  const label = "pages.failedTasks.behaviorEvidence.";
  const button = "border border-line rounded px-3 py-2 text-gov disabled:opacity-50";
  return <fieldset data-testid="behavior-evidence" disabled={busy || done} className="my-3 min-w-0 space-y-3 rounded border border-line p-3 text-caption">
    <legend>{text("title")}</legend>
    <p>{text("hint")}</p>
    <button data-testid="examples-load" className={button} onClick={() => void load()}>{text("load")}</button>
    {data && <>
      {data.examples.length < 2 && <p>{text("missing")}</p>}
      {data.examples.map(item => <div key={item.id} className="flex flex-wrap items-center gap-3">
        <span className="break-all">#{item.id} · {item.at} · {item.tool} {item.classes.join(' / ')} · {t(label + item.result)}</span>
        <label><input type="radio" name={"negative-" + taskId} checked={negative === item.id} disabled={positives.includes(item.id)}
          onChange={() => { setDigest(undefined); setMessage(""); setNegative(item.id); }} /> {text("negative")}</label>
        <label><input type="checkbox" checked={positives.includes(item.id)} disabled={negative === item.id || (positives.length >= 3 && !positives.includes(item.id))}
          onChange={event => { setDigest(undefined); setMessage(""); setPositives(event.target.checked ? [...positives, item.id] : positives.filter(id => id !== item.id)); }} /> {text("positive")}</label>
      </div>)}
      <label className="block">{text("outcome")}
        <textarea className="mt-1 w-full border border-line bg-panel p-2" maxLength={1000} value={outcome} onChange={event => { setOutcome(event.target.value); setDigest(undefined); setMessage(""); }} />
      </label>
      <div className="flex flex-wrap gap-2">
        {digest ? <button data-testid="examples-attach" className={button} onClick={() => void submit("attach")}>{text("attach")}</button>
          : <button data-testid="examples-preview" className={button} disabled={!negative || positives.length === 0 || !outcome.trim()} onClick={() => void submit("preview")}>{text("preview")}</button>}
        {data.revision > 0 && <button data-testid="examples-resume" className={button} disabled={!!negative || !!positives.length || !!outcome} onClick={() => void submit("resume")}>{text("resume")} · {data.revision}</button>}
        <button data-testid="examples-reject" className={button} onClick={() => { reset(); setData(null); }}>{text("reject")}</button>
      </div>
    </>}
    <p role="status" className="break-words">{message}</p>
  </fieldset>;
}
