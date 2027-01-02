import * as React from "react";
import { Link, type LinkProps, type To } from "react-router-dom";
import { useWorkspaceStamp } from "../../utils/scope-read.js";

/** Called at the source of a record link; an ID alone does not identify it.
 * A list or the installation's update page remains in the shell scope. */
export function sourceDestination(to: To, ref: string | undefined): To {
  if (!ref || typeof to !== "string" || !to.startsWith("/") || to.startsWith("//")) return to;
  const url = new URL(to, "http://console.invalid");
  const path = url.pathname;
  if (!(path.startsWith("/principles/") || path === "/examiner" || path.startsWith("/examiner/")
    || path === "/workbench" || path === "/reflection" || path === "/report-problem"
    || (path === "/activation" && (url.searchParams.has("activationId") || url.searchParams.has("ruleLineageId"))))) return to;
  if (!url.searchParams.has("workspaceRef")) url.searchParams.set("workspaceRef", ref);
  return url.pathname + url.search + url.hash;
}

export function WorkspaceLink({ to, ...props }: LinkProps) {
  const source = useWorkspaceStamp();
  return <Link {...props} to={sourceDestination(to, source?.workspaceRef)} />;
}
