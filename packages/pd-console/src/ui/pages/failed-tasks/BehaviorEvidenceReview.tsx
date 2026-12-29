import { useCallback, useState } from "react";
import { request } from "../../api.js";
import type { RequestOptions } from "../../api-client.js";
import type { ApiResponse } from "../../../types.js";
import type { ItemSource } from "../../utils/console-target.js";
import { actingAs } from "../../utils/console-target-store.js";

interface Example { id: number; classes: string[]; tool: string; at: string; result: string }
interface DetailItem extends Example { paramsPreview: string }
interface ExampleDetail extends DetailItem { priorContext: DetailItem[] }
interface PreviewReview { negative: ExampleDetail; positives: ExampleDetail[] }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isExample(item: unknown): item is Example {
  return record(item) && typeof item.id === "number" && Number.isSafeInteger(item.id) && typeof item.tool === "string"
    && Array.isArray(item.classes) && item.classes.every((key: unknown) => key === "vcs_commit" || key === "vcs_publish" || key === "vcs_rewrite")
    && typeof item.at === "string" && typeof item.result === "string";
}
function isDetailItem(item: unknown): item is DetailItem {
  return record(item) && typeof item.paramsPreview === "string" && isExample(item);
}
function isExampleDetail(item: unknown): item is ExampleDetail {
  return record(item) && Array.isArray(item.priorContext) && item.priorContext.every(isDetailItem) && isDetailItem(item);
}
function validate(value: unknown) {
  if (!record(value) || typeof value.revision !== "number" || !Number.isSafeInteger(value.revision)
    || !Array.isArray(value.examples) || !value.examples.every(isExample)) return null;
  return { revision: value.revision, examples: value.examples };
}
function validateDetailResponse(value: unknown) {
  if (!record(value) || !isExampleDetail(value.detail)) return null;
  return { detail: value.detail };
}

export function BehaviorEvidenceReview({ taskId, address = null, t }: {
  taskId: string;
  /** The workspace the task is a record of: every request of this review reaches it. */
  address?: ItemSource | null;
  t: (key: string) => string;
}) {
  const text = (key: string) => t("pages.failedTasks.behaviorEvidence." + key);
  // Inside the workspace that holds the task, whatever scope the page is shown in.
  const send = useCallback(
    <T,>(path: string, options: RequestOptions | undefined, validate: (value: unknown) => T | null): Promise<ApiResponse<T>> =>
      actingAs(address, () => request<T>(path, options, validate)),
    [address],
  );
  const [data, setData] = useState<ReturnType<typeof validate>>(null);
  const [details, setDetails] = useState<Record<number, ExampleDetail>>({});
  const [openDetails, setOpenDetails] = useState<Record<number, boolean>>({});
  const [review, setReview] = useState<PreviewReview | null>(null);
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
    setReview(null);
    setNegative(undefined);
    setPositives([]);
    setOutcome("");
    setMessage("");
  }
  async function load() {
    reset();
    setData(null);
    setDetails({});
    setOpenDetails({});
    setBusy(true);
    const result = await send(url, undefined, validate);
    setBusy(false);
    if (result.success) setData(result.data);
    else setMessage(text("error") + " " + result.error);
  }
  async function toggleDetail(id: number) {
    if (openDetails[id]) {
      setOpenDetails(prev => ({ ...prev, [id]: false }));
      return;
    }
    if (details[id]) {
      setOpenDetails(prev => ({ ...prev, [id]: true }));
      return;
    }
    setBusy(true);
    const result = await send(url + "?toolCallId=" + encodeURIComponent(String(id)), undefined, validateDetailResponse);
    setBusy(false);
    if (result.success) {
      setDetails(prev => ({ ...prev, [id]: result.data.detail }));
      setOpenDetails(prev => ({ ...prev, [id]: true }));
    } else setMessage(text("error") + " " + result.error);
  }
  async function submit(action: "preview" | "attach" | "resume") {
    if (!data) return;
    setBusy(true);
    const response = await actingAs(address, () => request(url, {
      method: "POST",
      body: JSON.stringify({ action, revision: data.revision, confirm: action !== "preview",
        ...(action === "resume" ? {} : { negative, positives, outcome, digest }) }),
    }));
    setBusy(false);
    if (!response.success || !record(response.data)) {
      setDigest(undefined);
      setReview(null);
      setMessage(text("error") + (response.success ? "" : " " + response.error));
      return;
    }
    const result = response.data;
    if (result.status === "dry_run" && typeof result.digest === "string") {
      setDigest(result.digest);
      if (record(result.review) && isExampleDetail(result.review.negative)
        && Array.isArray(result.review.positives) && result.review.positives.every(isExampleDetail)) {
        setReview({ negative: result.review.negative, positives: result.review.positives });
      }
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
  const renderDetailBlock = (detail: ExampleDetail) => (
    <div className="mt-1 space-y-1 rounded border border-line/60 bg-panel p-2 text-xs">
      <div className="break-all"><strong>{text("params")}:</strong> <code>{detail.paramsPreview}</code></div>
      <div>
        <strong>{text("context")}:</strong>{" "}
        {detail.priorContext.length === 0 ? <span>{text("noContext")}</span> : (
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {detail.priorContext.map(ctx => (
              <li key={ctx.id} className="break-all">
                #{ctx.id} · {ctx.at} · {ctx.tool} · {t(label + ctx.result)} · <code>{ctx.paramsPreview}</code>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
  return <fieldset data-testid="behavior-evidence" disabled={busy || done} className="my-3 min-w-0 space-y-3 rounded border border-line p-3 text-caption">
    <legend>{text("title")}</legend>
    <p>{text("hint")}</p>
    <button data-testid="examples-load" className={button} onClick={() => void load()}>{text("load")}</button>
    {data && <>
      {data.examples.length < 2 && <p>{text("missing")}</p>}
      {data.examples.map(item => <div key={item.id} className="space-y-1">
        <div className="flex flex-wrap items-center gap-3">
          <span className="break-all">#{item.id} · {item.at} · {item.tool} {item.classes.join(' / ')} · {t(label + item.result)}</span>
          <button type="button" data-testid={"example-detail-" + item.id} className="underline text-gov disabled:opacity-50"
            onClick={() => void toggleDetail(item.id)}>{openDetails[item.id] ? text("hide") : text("inspect")}</button>
          <label><input type="radio" name={"negative-" + taskId} checked={negative === item.id} disabled={positives.includes(item.id)}
            onChange={() => { setDigest(undefined); setReview(null); setMessage(""); setNegative(item.id); }} /> {text("negative")}</label>
          <label><input type="checkbox" checked={positives.includes(item.id)} disabled={negative === item.id || (positives.length >= 3 && !positives.includes(item.id))}
            onChange={event => { setDigest(undefined); setReview(null); setMessage(""); setPositives(event.target.checked ? [...positives, item.id] : positives.filter(id => id !== item.id)); }} /> {text("positive")}</label>
        </div>
        {openDetails[item.id] && details[item.id] ? renderDetailBlock(details[item.id]!) : null}
      </div>)}
      <label className="block">{text("outcome")}
        <textarea className="mt-1 w-full border border-line bg-panel p-2" maxLength={1000} value={outcome} onChange={event => { setOutcome(event.target.value); setDigest(undefined); setReview(null); setMessage(""); }} />
      </label>
      {review && <div data-testid="examples-preview-review" className="space-y-2 rounded border border-line p-2">
        <div className="font-medium">{text("reviewDiff")}</div>
        <div>
          <div className="font-medium">{text("negative")}: #{review.negative.id} · {review.negative.tool}</div>
          {renderDetailBlock(review.negative)}
        </div>
        {review.positives.map(pos => <div key={pos.id}>
          <div className="font-medium">{text("positive")}: #{pos.id} · {pos.tool}</div>
          {renderDetailBlock(pos)}
        </div>)}
      </div>}
      <div className="flex flex-wrap gap-2">
        {digest ? <button data-testid="examples-attach" className={button} onClick={() => void submit("attach")}>{text("attach")}</button>
          : <button data-testid="examples-preview" className={button} disabled={!negative || positives.length === 0 || !outcome.trim()} onClick={() => void submit("preview")}>{text("preview")}</button>}
        {data.revision > 0 && <button data-testid="examples-resume" className={button} disabled={!!negative || !!positives.length || !!outcome} onClick={() => void submit("resume")}>{text("resume")} · {data.revision}</button>}
        <button data-testid="examples-reject" className={button} onClick={() => { reset(); setData(null); setDetails({}); setOpenDetails({}); }}>{text("reject")}</button>
      </div>
    </>}
    <p role="status" className="break-words">{message}</p>
  </fieldset>;
}
