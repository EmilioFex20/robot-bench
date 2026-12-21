import assert from "node:assert/strict";
import test from "node:test";

import { TaskState } from "@a2a-js/sdk";
import type { AgentExecutor } from "@a2a-js/sdk/server";
import {
  createBenchAgent,
  isApproval,
  isBenchRequest,
  workItemFromParts,
} from "../src/bench-agent.js";

type Event = { kind: string; payload: Record<string, unknown> };

function bus() {
  const events: Event[] = [];
  return {
    events,
    bus: {
      publish(event: unknown) {
        const e = event as { kind?: string; payload?: unknown; $case?: string };
        // AgentEvent helpers produce tagged unions; keep them generic.
        const kind =
          (e as { kind?: string }).kind ??
          Object.keys(e as object).find((k) => k !== "metadata") ??
          "unknown";
        events.push({ kind, payload: e as Record<string, unknown> });
      },
      on() {},
      off() {},
      once() {},
      removeAllListeners() {},
      finished() {},
    },
  };
}

const workItemData = {
  content: {
    $case: "data",
    value: {
      invocationType: "ISSUE_ASSIGNMENT",
      issue: {
        id: "10003",
        key: "ROBOT-3",
        summary:
          "Robot sometimes hits obstacles since the last firmware update",
        description:
          "Requirement: the robot must brake within 200 ms of an obstacle appearing closer than 30 cm.\n\nFirmware in the field: v1.6.0.",
      },
    },
  },
};

function context(parts: unknown[], taskId = "t1") {
  return {
    taskId,
    contextId: "c1",
    task: undefined,
    userMessage: { parts },
    context: {
      tenant: "cloud-1",
      user: {
        forgeRemoteContext: {
          fit: {
            app: { apiBaseUrl: "https://api.example/ex/jira/x" },
            principal: "u1",
            context: { cloudId: "cloud-1" },
          },
          forwardedTokens: { user: { token: "tok" } },
        },
      },
    },
  } as never;
}

function stateOf(event: Event): string | undefined {
  const json = JSON.stringify(event.payload);
  const match = /"state":(\d+|"[A-Z_]+")/.exec(json);
  if (!match) return undefined;
  const raw = match[1] as string;
  return /^\d+$/.test(raw) ? TaskState[Number(raw)] : raw.replaceAll('"', "");
}

test("reads the work item from Jira's data part", () => {
  const item = workItemFromParts([workItemData]);
  assert.equal(item.key, "ROBOT-3");
  assert.equal(item.id, "10003");
  assert.ok(isBenchRequest(item, ""));
  assert.ok(
    !isBenchRequest(
      { summary: "Investigate the login fix", description: "" },
      "",
    ),
  );
});

test("understands yes and no in English and Spanish", () => {
  assert.equal(isApproval("Yes please"), true);
  assert.equal(isApproval("sí, aplícalo"), true);
  assert.equal(isApproval("no"), false);
  assert.equal(isApproval("what?"), undefined);
});

test("runs reproduce, bisect, approval, fix and posts the report", async () => {
  const calls: { url: string; method: string; body: string | undefined }[] = [];
  const jiraFetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body as string | undefined,
    });
    if (url.includes("/search/jql"))
      return new Response(
        JSON.stringify({
          issues: [
            {
              key: "ROBOT-1",
              fields: {
                summary:
                  "Add median filter to ignore false ultrasonic readings",
              },
            },
          ],
        }),
        { status: 200 },
      );
    return new Response("{}", { status: 201 });
  }) as typeof fetch;
  let fallbackUsed = false;
  const fallback: AgentExecutor = {
    async execute() {
      fallbackUsed = true;
    },
    async cancelTask() {},
  };
  const agent = createBenchAgent({ fallback, jiraFetch, stepMs: 0 });

  const first = bus();
  await agent.execute(
    context([{ content: { $case: "text", value: "Fix this" } }, workItemData]),
    first.bus as never,
  );
  assert.equal(fallbackUsed, false);
  const states = first.events.map(stateOf).filter(Boolean);
  assert.equal(
    first.events[0]?.kind === "task" ||
      JSON.stringify(first.events[0]?.payload).includes('"history"'),
    true,
    "first event is the Task",
  );
  assert.equal(states.at(-1), "TASK_STATE_INPUT_REQUIRED");
  const transcript = JSON.stringify(first.events);
  assert.match(transcript, /First bad version: v1\.4\.0/);
  assert.match(transcript, /ROBOT-1/);
  assert.match(transcript, /Testing v1\.3\.0/);
  const jql = decodeURIComponent(calls[0]?.url ?? "");
  assert.match(jql, /project = "ROBOT"/);
  assert.match(jql, /key != ROBOT-3/);

  const second = bus();
  await agent.execute(
    context([{ content: { $case: "text", value: "yes" } }]),
    second.bus as never,
  );
  const secondStates = second.events.map(stateOf).filter(Boolean);
  assert.equal(secondStates.at(-1), "TASK_STATE_COMPLETED");
  assert.match(JSON.stringify(second.events), /v1\.6\.1 passes/);
  const comment = calls.find((c) => c.method === "POST");
  assert.ok(comment, "posted a comment");
  assert.match(comment.url, /\/rest\/api\/3\/issue\/10003\/comment$/);
  assert.match(comment.body ?? "", /First bad version: v1.4.0/);
});

test("other work items go to the simulator", async () => {
  let fallbackUsed = false;
  const agent = createBenchAgent({
    fallback: {
      async execute() {
        fallbackUsed = true;
      },
      async cancelTask() {},
    },
    stepMs: 0,
  });
  await agent.execute(
    context(
      [
        {
          content: {
            $case: "data",
            value: {
              issue: {
                key: "ROBOT-2",
                summary:
                  "Investigate the login fix in the session refresh flow",
              },
            },
          },
        },
      ],
      "t2",
    ),
    bus().bus as never,
  );
  assert.equal(fallbackUsed, true);
});
