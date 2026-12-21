// Robot Bench agent: takes a Jira bug about the collision brake, reproduces it
// on the test bench, bisects the firmware history to find the version that
// broke it, finds the Jira ticket that asked for that change, and, after the
// user approves, verifies a fix and posts the before/after on the work item.
//
// Work items that are not about the brake go to the fallback executor (the
// scenario simulator), so the original walkthrough keeps working.

import { type Artifact, TaskState, type TaskStatus } from "@a2a-js/sdk";
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from "@a2a-js/sdk/server";
import {
  bisect,
  FIRMWARE_HISTORY,
  type FirmwareVersion,
  filterDelayMs,
  PROPOSED_FIX,
  parseRequirement,
  RESUME_CM,
  runTrials,
  STOP_CM,
  type TrialSummary,
  versionByName,
} from "./brake-bench.js";
import {
  agentMessage,
  type Delay,
  type Diagnostics,
  type JiraCallbackCredentials,
  jiraCallbackCredentials,
} from "./scenario-runner.js";
import type { ScenarioTransport } from "./scenario-presentation.js";

const TRIALS = 50;
const REPORT_ID = "bench-report";

export type WorkItem = {
  id?: string;
  key?: string;
  summary: string;
  description: string;
};

type Culprit = { key: string; summary: string } | undefined;

type BenchSession = {
  taskId: string;
  contextId: string;
  workItem: WorkItem;
  budgetMs: number;
  field: FirmwareVersion;
  before: TrialSummary;
  lastGood: TrialSummary | undefined;
  culprit: Culprit;
  firstBad: FirmwareVersion;
  status?: TaskStatus;
  canceled: boolean;
};

export type BenchAgentOptions = {
  fallback: AgentExecutor;
  delay?: Delay;
  diagnostics?: Diagnostics;
  jiraFetch?: typeof fetch;
  transport?: () => ScenarioTransport;
  stepMs?: number;
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Atlassian Document Format arrives converted to text, but accept ADF too.
function plain(value: unknown): string {
  if (typeof value === "string") return value;
  const node = record(value);
  if (typeof node.text === "string") return node.text;
  if (Array.isArray(node.content))
    return node.content.map(plain).join(node.type === "doc" ? "\n" : "");
  return "";
}

export function partsText(parts: unknown[]): string {
  return parts
    .map((part) => {
      const value = record(part);
      const content = record(value.content);
      const text =
        value.text ?? (content.$case === "text" ? content.value : undefined);
      return typeof text === "string" ? text : "";
    })
    .filter(Boolean)
    .join("\n");
}

export function workItemFromParts(parts: unknown[]): WorkItem {
  const data = parts
    .map((part) => {
      const value = record(part);
      const content = record(value.content);
      return (
        value.data ?? (content.$case === "data" ? content.value : undefined)
      );
    })
    .find((value) => value !== undefined);
  const context = record(record(data).invocationContext ?? data);
  const item = record(context.workItem ?? context.issue);
  const fields = record(item.fields);
  const workItem: WorkItem = {
    summary: str(item.summary) ?? str(fields.summary) ?? "",
    description: plain(item.description ?? fields.description),
  };
  const id =
    str(item.id) ?? (typeof item.id === "number" ? String(item.id) : undefined);
  const key = str(item.key) ?? str(fields.key);
  if (id) workItem.id = id;
  if (key) workItem.key = key;
  return workItem;
}

const BRAKE_TOPIC =
  /\b(brak\w*|collision|collide\w*|obstacle\w*|crash\w*|bump\w*|hits?)\b|fren\w*|choca\w*|colisi\w*|obst[aá]culo/i;

export function isBenchRequest(workItem: WorkItem, text: string): boolean {
  return BRAKE_TOPIC.test(
    `${workItem.summary}\n${workItem.description}\n${text}`,
  );
}

export function isApproval(text: string): boolean | undefined {
  const reply = text.trim().toLowerCase();
  const word = "(?![a-z0-9áéíóúñ])";
  if (
    new RegExp(
      `^(y|yes|yep|ok|okay|go|approve\\w*|s[ií]|dale|apl[ií]ca\\w*)${word}`,
    ).test(reply)
  )
    return true;
  if (new RegExp(`^(n|no|nope|stop|cancel\\w*|reject\\w*)${word}`).test(reply))
    return false;
  return undefined;
}

function row(summary: TrialSummary, verdict = ""): string {
  return `| v${summary.version} | ${summary.misses}/${summary.trials} | ${summary.latencyP50} ms | ${summary.latencyMax} ms | ${summary.falseBrakes} |${verdict ? ` ${verdict} |` : ""}`;
}

function textArtifact(text: string): Artifact {
  return {
    artifactId: REPORT_ID,
    name: "Brake bench report",
    description: "Trials, bisect and fix verification from the robot bench",
    parts: [
      {
        content: { $case: "text", value: text },
        filename: "",
        mediaType: "text/markdown",
        metadata: {},
      },
    ],
    metadata: {},
    extensions: [],
  };
}

// --- Jira REST, as the invoking user --------------------------------------

async function jiraRequest(
  jiraFetch: typeof fetch,
  credentials: JiraCallbackCredentials,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const base = credentials.apiBaseUrl.replace(/\/+$/, "");
  return jiraFetch(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${credentials.userToken}`,
      Accept: "application/json",
      ...(init?.body ? { "content-type": "application/json" } : {}),
    },
  });
}

async function findRequestingTicket(
  jiraFetch: typeof fetch,
  credentials: JiraCallbackCredentials | undefined,
  workItem: WorkItem,
  firmware: FirmwareVersion,
): Promise<Culprit> {
  const project = workItem.key?.split("-")[0];
  if (!credentials || !project || !firmware.ticketSearch) return undefined;
  const jql = `project = "${project}" AND text ~ "\\"${firmware.ticketSearch}\\""${
    workItem.key ? ` AND key != ${workItem.key}` : ""
  } ORDER BY created ASC`;
  try {
    const response = await jiraRequest(
      jiraFetch,
      credentials,
      `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=1`,
    );
    if (!response.ok) return undefined;
    const body = record(await response.json());
    const issue = record((body.issues as unknown[] | undefined)?.[0]);
    const key = str(issue.key);
    const summary = str(record(issue.fields).summary);
    return key ? { key, summary: summary ?? "" } : undefined;
  } catch {
    return undefined;
  }
}

type AdfNode = Record<string, unknown>;
const t = (text: string, strong = false): AdfNode =>
  strong
    ? { type: "text", text, marks: [{ type: "strong" }] }
    : { type: "text", text };
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const bullets = (items: AdfNode[][]): AdfNode => ({
  type: "bulletList",
  content: items.map((content) => ({
    type: "listItem",
    content: [p(...content)],
  })),
});

export function reportComment(
  session: BenchSession,
  after: TrialSummary,
): AdfNode {
  const { before, budgetMs, firstBad, culprit, lastGood } = session;
  return {
    type: "doc",
    version: 1,
    content: [
      {
        type: "heading",
        attrs: { level: 3 },
        content: [t("Robot Bench: brake regression found and fix verified")],
      },
      p(
        t("Requirement: "),
        t(
          `brake within ${budgetMs} ms of an obstacle closer than ${STOP_CM} cm`,
          true,
        ),
        t(
          `. Bench: simulated, ${before.trials} trials per version, same brake logic as the firmware.`,
        ),
      ),
      bullets([
        [
          t(`Before (v${before.version}): `, true),
          t(
            `${before.misses}/${before.trials} trials over budget, worst ${before.latencyMax} ms.`,
          ),
        ],
        [
          t(`First bad version: v${firstBad.version}`, true),
          t(
            ` (${firstBad.change})${lastGood ? `; v${lastGood.version} was within budget` : ""}.`,
          ),
        ],
        [
          t("Requested in: ", true),
          t(
            culprit
              ? `${culprit.key}: ${culprit.summary}`
              : "no matching ticket found in this project",
          ),
        ],
        [
          t("Root cause: ", true),
          t(
            `a ${firstBad.window}-reading median filter waits ${filterDelayMs(firstBad)} ms of extra readings before braking.`,
          ),
        ],
        [
          t(`After (v${after.version}): `, true),
          t(
            `${after.misses}/${after.trials} over budget, worst ${after.latencyMax} ms; false brakes ${after.falseBrakes} (v${lastGood?.version ?? "?"} without a filter: ${lastGood?.falseBrakes ?? "?"}).`,
          ),
        ],
      ]),
      p(t(`Proposed change: ${PROPOSED_FIX.change}.`)),
    ],
  };
}

// --- The executor ---------------------------------------------------------

export function createBenchAgent({
  fallback,
  delay = async () => {},
  diagnostics = () => {},
  jiraFetch = fetch,
  transport = () => "streaming",
  stepMs = 1200,
}: BenchAgentOptions): AgentExecutor {
  const sessions = new Map<string, BenchSession>();

  return {
    async execute(requestContext: RequestContext, eventBus: ExecutionEventBus) {
      const { taskId, contextId, task, userMessage } = requestContext;
      const parts = userMessage.parts as unknown[];
      const text = partsText(parts);
      const existing = sessions.get(taskId);
      const credentials = jiraCallbackCredentials(requestContext as never);

      let first = true;
      const publish = (state: TaskState, message: string) => {
        const status: TaskStatus = {
          state,
          message: agentMessage(taskId, contextId, message),
          timestamp: new Date().toISOString(),
        };
        if (existing) existing.status = status;
        else if (session) session.status = status;
        if (first)
          eventBus.publish(
            AgentEvent.task(
              task
                ? ({ ...(task as object), status } as never)
                : {
                    id: taskId,
                    contextId,
                    artifacts: [],
                    history: [],
                    metadata: {},
                    status,
                  },
            ),
          );
        else
          eventBus.publish(
            AgentEvent.statusUpdate({
              taskId,
              contextId,
              status,
              metadata: {},
            }),
          );
        first = false;
        diagnostics({
          event: "agent-status",
          taskId,
          contextId,
          source: "bench",
          state: TaskState[state],
          message: message.split("\n")[0],
        });
      };
      const report = (markdown: string, append: boolean, lastChunk = false) => {
        eventBus.publish(
          AgentEvent.artifactUpdate({
            taskId,
            contextId,
            artifact: textArtifact(markdown),
            append,
            lastChunk,
            metadata: {},
          }),
        );
      };
      const step = () => delay(stepMs);
      let session: BenchSession | undefined;

      // ---- Resume: the user answered the approval question ----
      if (existing) {
        session = existing;
        if (transport() === "streaming" && existing.status)
          eventBus.publish(
            AgentEvent.task(
              task
                ? ({ ...(task as object), status: existing.status } as never)
                : {
                    id: taskId,
                    contextId,
                    artifacts: [],
                    history: [],
                    metadata: {},
                    status: existing.status,
                  },
            ),
          );
        first = false;
        const answer = isApproval(text);
        if (answer === undefined) {
          publish(
            TaskState.TASK_STATE_INPUT_REQUIRED,
            `Please reply **yes** to flash v${PROPOSED_FIX.version} to the bench and verify it, or **no** to stop here.`,
          );
          return;
        }
        if (!answer) {
          report(
            "\n\n_Stopped by the user before flashing a fix._\n",
            true,
            true,
          );
          publish(
            TaskState.TASK_STATE_COMPLETED,
            `Stopped without flashing anything. The regression report stays in this session: v${existing.firstBad.version} broke the ${existing.budgetMs} ms requirement.`,
          );
          sessions.delete(taskId);
          return;
        }
        publish(
          TaskState.TASK_STATE_WORKING,
          `Flashing v${PROPOSED_FIX.version} to the bench and re-running ${TRIALS} trials…`,
        );
        await step();
        if (existing.canceled) return;
        const after = runTrials(PROPOSED_FIX, existing.budgetMs, TRIALS);
        report(
          [
            "",
            "",
            `## 4. Verify v${PROPOSED_FIX.version}`,
            "",
            "| firmware | over budget | p50 | worst | false brakes |",
            "| --- | --- | --- | --- | --- |",
            row(existing.before),
            ...(existing.lastGood ? [row(existing.lastGood)] : []),
            row(after),
            "",
            after.passed
              ? `v${PROPOSED_FIX.version} meets the ${existing.budgetMs} ms requirement and keeps ignoring most false readings.`
              : `v${PROPOSED_FIX.version} still misses the requirement.`,
          ].join("\n"),
          true,
          true,
        );
        let posted = false;
        if (credentials && (existing.workItem.id ?? existing.workItem.key)) {
          try {
            const response = await jiraRequest(
              jiraFetch,
              credentials,
              `/rest/api/3/issue/${encodeURIComponent(existing.workItem.id ?? existing.workItem.key ?? "")}/comment`,
              {
                method: "POST",
                body: JSON.stringify({ body: reportComment(existing, after) }),
              },
            );
            posted = response.ok;
            diagnostics({
              event: "jira-response",
              taskId,
              action: "comment",
              httpStatus: response.status,
            });
          } catch {
            posted = false;
          }
        }
        publish(
          after.passed
            ? TaskState.TASK_STATE_COMPLETED
            : TaskState.TASK_STATE_FAILED,
          [
            after.passed
              ? `**v${PROPOSED_FIX.version} passes:** ${after.misses}/${after.trials} trials over ${existing.budgetMs} ms (worst ${after.latencyMax} ms, was ${existing.before.latencyMax} ms).`
              : `**v${PROPOSED_FIX.version} still fails:** ${after.misses}/${after.trials} trials over budget.`,
            `False brakes: ${after.falseBrakes} (v${existing.lastGood?.version ?? "?"} had ${existing.lastGood?.falseBrakes ?? "?"}).`,
            posted
              ? `Posted the before/after report on ${existing.workItem.key ?? "the work item"}.`
              : "Could not post the report on the work item; it is in this session.",
          ].join("\n\n"),
        );
        sessions.delete(taskId);
        return;
      }

      // ---- New request: only brake bugs are ours ----
      const workItem = workItemFromParts(parts);
      if (!isBenchRequest(workItem, text)) {
        await fallback.execute(requestContext, eventBus);
        return;
      }

      const ticketText = `${workItem.summary}\n${workItem.description}`;
      const { budgetMs, fieldVersion } = parseRequirement(ticketText);
      const field = versionByName(fieldVersion) as FirmwareVersion;
      const label = workItem.key ?? "this work item";
      sessions.set(taskId, {
        taskId,
        contextId,
        workItem,
        budgetMs,
        field,
        before: runTrials(field, budgetMs, TRIALS),
        lastGood: undefined,
        culprit: undefined,
        firstBad: field,
        canceled: false,
      });
      session = sessions.get(taskId) as BenchSession;
      const current = session;
      const canceledOrDone = () => current.canceled;
      diagnostics({
        event: "bench-selected",
        taskId,
        contextId,
        workItemKey: workItem.key,
        budgetMs,
        fieldVersion,
      });

      publish(
        TaskState.TASK_STATE_WORKING,
        `Read ${label}. Requirement: **brake within ${budgetMs} ms** of an obstacle closer than ${STOP_CM} cm. Firmware in the field: **v${field.version}**. Running ${TRIALS} trials on the bench…`,
      );
      report(
        [
          `# Brake bench report: ${label}`,
          "",
          `**Requirement:** brake within ${budgetMs} ms of an obstacle closer than ${STOP_CM} cm (resume above ${RESUME_CM} cm).`,
          `**Bench:** simulated. It runs the firmware's brake logic, checked bit for bit against the C++ build, with sensor noise and false short echoes.`,
        ].join("\n"),
        false,
      );
      await step();
      if (canceledOrDone()) return;

      const before = session.before;
      report(
        [
          "",
          "",
          `## 1. Reproduce on v${before.version}`,
          "",
          "| firmware | over budget | p50 | worst | false brakes |",
          "| --- | --- | --- | --- | --- |",
          row(before),
        ].join("\n"),
        true,
      );
      if (before.passed) {
        report(
          "\n\nNo trial exceeded the budget, so there is no regression to bisect.",
          true,
          true,
        );
        publish(
          TaskState.TASK_STATE_COMPLETED,
          `Could not reproduce: 0/${TRIALS} trials exceeded ${budgetMs} ms on v${before.version} (worst ${before.latencyMax} ms).`,
        );
        sessions.delete(taskId);
        return;
      }

      const history = FIRMWARE_HISTORY.slice(
        0,
        FIRMWARE_HISTORY.findIndex((v) => v.version === field.version) + 1,
      );
      publish(
        TaskState.TASK_STATE_WORKING,
        `**Reproduced:** ${before.misses}/${before.trials} trials braked later than ${budgetMs} ms (worst ${before.latencyMax} ms). Bisecting firmware v${history[0]?.version} … v${field.version}…`,
      );
      report(
        [
          "",
          "",
          "## 2. Bisect the firmware history",
          "",
          "| firmware | over budget | p50 | worst | false brakes | verdict |",
          "| --- | --- | --- | --- | --- | --- |",
        ].join("\n"),
        true,
      );

      const steps: { firmware: FirmwareVersion; summary: TrialSummary }[] = [];
      const result = bisect(history, budgetMs, TRIALS, (s) => steps.push(s));
      for (const s of steps) {
        await step();
        if (canceledOrDone()) return;
        const verdict = s.summary.passed ? "good" : "bad";
        report(`\n${row(s.summary, verdict)}`, true);
        publish(
          TaskState.TASK_STATE_WORKING,
          `Testing v${s.firmware.version}: ${s.summary.misses}/${s.summary.trials} over budget → **${verdict}**.`,
        );
      }
      if (!result) {
        publish(
          TaskState.TASK_STATE_FAILED,
          "The firmware history is too short to bisect.",
        );
        sessions.delete(taskId);
        return;
      }
      session.firstBad = result.firstBad;
      session.lastGood = runTrials(result.lastGood, budgetMs, TRIALS);

      await step();
      if (canceledOrDone()) return;
      session.culprit = await findRequestingTicket(
        jiraFetch,
        credentials,
        workItem,
        result.firstBad,
      );
      const culprit = session.culprit;
      const extra = filterDelayMs(result.firstBad);
      report(
        [
          "",
          "",
          "## 3. Root cause",
          "",
          `**First bad version: v${result.firstBad.version}** (v${result.lastGood.version} is good). Change: ${result.firstBad.change}.`,
          culprit
            ? `Requested in **${culprit.key}**: ${culprit.summary}.`
            : "No ticket in this project matches that change.",
          "",
          `A median of ${result.firstBad.window} readings only drops below ${STOP_CM} cm after ${Math.ceil(result.firstBad.window / 2)} readings, so it waits **${extra} ms** of extra readings (${result.firstBad.periodMs} ms each) before braking. Before the change, the worst case was ${session.lastGood.latencyMax} ms; after it, the obstacle can be up to ${before.latencyMax} ms old.`,
          "",
          `The filter was added for a real reason: without it, v${result.lastGood.version} braked for nothing ${session.lastGood.falseBrakes} times in ${TRIALS} trials.`,
        ].join("\n"),
        true,
      );
      publish(
        TaskState.TASK_STATE_INPUT_REQUIRED,
        [
          `**First bad version: v${result.firstBad.version}**: ${result.firstBad.change}.${culprit ? ` Requested in **${culprit.key}** ("${culprit.summary}").` : ""}`,
          `The ${result.firstBad.window}-reading median waits ${extra} ms of extra readings before it brakes.`,
          `**Proposed fix v${PROPOSED_FIX.version}:** ${PROPOSED_FIX.change}.`,
          "Reply **yes** to flash it to the bench, re-run the trials and post the before/after on the work item, or **no** to stop here.",
        ].join("\n\n"),
      );
    },

    async cancelTask(taskId: string, eventBus: ExecutionEventBus) {
      const session = sessions.get(taskId);
      if (!session) return fallback.cancelTask(taskId, eventBus);
      session.canceled = true;
      sessions.delete(taskId);
      eventBus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId: session.contextId,
          status: {
            state: TaskState.TASK_STATE_CANCELED,
            message: agentMessage(
              taskId,
              session.contextId,
              "Bench run canceled.",
            ),
            timestamp: new Date().toISOString(),
          },
          metadata: {},
        }),
      );
    },
  };
}
