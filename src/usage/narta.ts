// Observe the individual MCP call (also inside Code Mode), never the script's
// return value, arguments or human-readable content.
export function taskTracker() {
  const keys = new Map<string, string>();

  function observe(event: any): void {
    if (
      event?.status !== "completed" ||
      typeof event.sessionID !== "string" ||
      !event.sessionID
    )
      return;
    const namespace = event.info?.options?.namespace;
    if (
      namespace !== undefined &&
      namespace !== "narta" &&
      namespace !== "narta-agent"
    )
      return;
    const tool = event.tool;
    if (typeof tool !== "string") return;
    const name =
      namespace && !tool.startsWith(`${namespace}_`)
        ? `${namespace}_${tool}`
        : tool;
    const match = /^(?:narta-agent|narta)_(take_task|submit_for_review)$/.exec(
      name,
    );
    if (!match) return;

    if (event.result?.metadata?.isError) return;
    const output = event.result?.output;
    if (
      output?.isError ||
      output?.error ||
      output?.errors?.length ||
      output?.ok === false
    )
      return;
    const key = output?.data?.key;
    if (typeof key !== "string" || !/^T-[0-9]+$/.test(key)) return;

    if (match[1] === "take_task") keys.set(event.sessionID, key);
    else if (keys.get(event.sessionID) === key) keys.delete(event.sessionID);
  }

  function lookup(sessionID: string, parentID?: string): string | undefined {
    return keys.get(sessionID) ?? (parentID ? keys.get(parentID) : undefined);
  }

  function snapshot() {
    const active = new Map(keys);
    return (sessionID: string, parentID?: string) =>
      active.get(sessionID) ?? (parentID ? active.get(parentID) : undefined);
  }

  return { observe, lookup, snapshot };
}
