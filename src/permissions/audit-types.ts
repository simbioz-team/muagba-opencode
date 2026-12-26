// Only identifiers and category codes here. Never pass input, patterns or error text.
export type AuditRule = {
  source: string;
  file?: string;
  group: "allow" | "ask" | "deny";
  effect?: "allow" | "ask" | "deny";
  position: number;
};

export type AuditEvent = {
  kind:
    | "attempt"
    | "decision"
    | "question"
    | "answer"
    | "blocked"
    | "deferred"
    | "error";
  session: string;
  operation: string;
  id?: string; // stable delivery id; questions and answers deduplicate by request
  at?: number; // Unix milliseconds
  attempt?: string; // distinct attempts may share one model call
  request?: string;
  call?: string;
  task?: string;
  parent?: string;
  role?: string;
  model?: string;
  mode?: "day" | "night";
  tool?: string;
  stage?: string;
  source?: string;
  reason?: string;
  rules?: readonly AuditRule[];
  decision?: "allow" | "ask" | "deny";
  answer?: "once" | "always" | "reject";
  saved?: boolean;
  taskBlocked?: boolean;
};

export type AuditFilters = Partial<
  Pick<
    AuditEvent,
    | "session"
    | "task"
    | "role"
    | "mode"
    | "tool"
    | "stage"
    | "parent"
    | "model"
    | "operation"
  >
> & { project?: string; from?: number; to?: number };
