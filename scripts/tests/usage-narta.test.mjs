import assert from "node:assert/strict";
import test from "node:test";
import { taskTracker } from "../../src/usage/narta.ts";

function completed(tool, key, sessionID = "main") {
  return {
    tool,
    sessionID,
    status: "completed",
    codemode: false,
    result: { output: { data: { key } } },
  };
}

test("only the confirmed key is associated with a session and its direct children", () => {
  const { observe, lookup } = taskTracker();
  const event = completed("narta-agent_take_task", "T-2541");
  observe(event);
  event.result.output.data.key = "T-99";
  assert.equal(lookup("main"), "T-2541");
  assert.equal(lookup("child", "main"), "T-2541");
  assert.equal(lookup("grandchild", "child"), undefined);
  assert.equal(lookup("other"), undefined);
  assert.equal(taskTracker().lookup("main"), undefined);
  observe(completed("narta_take_task", "T-42", "child"));
  assert.equal(lookup("child", "main"), "T-42");
  assert.equal(lookup("main"), "T-2541");
});

test("code mode: a new take replaces the key and only matching successful submission clears it", () => {
  const { observe, lookup } = taskTracker();
  observe(completed("narta_take_task", "T-1"));
  observe({ ...completed("narta-agent_take_task", "T-2"), codemode: true });
  observe(completed("narta_submit_for_review", "T-1"));
  observe({
    ...completed("narta-agent_submit_for_review", "T-2"),
    status: "error",
  });
  assert.equal(lookup("main"), "T-2");
  observe({
    ...completed("submit_for_review", "T-2"),
    info: { options: { namespace: "narta-agent" } },
    codemode: true,
  });
  assert.equal(lookup("child", "main"), undefined);
});

test("no attribution from inputs, text, errors, unrelated tools or malformed keys", () => {
  const { observe, lookup } = taskTracker();
  const take = completed("narta_take_task", "T-123");
  for (const event of [
    { ...take, status: "error" },
    { ...take, tool: "execute", codemode: true },
    { ...take, tool: "other_narta_take_task" },
    { ...take, tool: "narta_get_task" },
    {
      ...take,
      tool: "narta_take_task",
      info: { options: { namespace: "other" } },
    },
    {
      ...take,
      input: take.result.output,
      result: { content: JSON.stringify(take.result.output) },
    },
    { ...take, result: { output: JSON.stringify(take.result.output) } },
    { ...take, result: { ...take.result, metadata: { isError: true } } },
    { ...take, result: { output: { ...take.result.output, isError: true } } },
    {
      ...take,
      result: {
        output: { ...take.result.output, errors: [{ code: "denied" }] },
      },
    },
    ...["T-", "T-123 text", "task T-123", ["T-123"], null].map((key) =>
      completed(take.tool, key),
    ),
  ]) {
    observe(event);
    assert.equal(lookup("main"), undefined);
  }
});
