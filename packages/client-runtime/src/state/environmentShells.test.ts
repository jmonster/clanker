import { it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import { recordRpcStream } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));

it.effect("applies a change to a chat list without dropping the chats it leaves out", () => {
  const box = Story.Host.define("env-chat-changes", {
    label: "Chats Box",
    httpBaseUrl: "https://env-chat-changes.example.test",
  });
  const projectId = ProjectId.make("conversation:apple");
  const epoch = DateTime.formatIso(DateTime.makeUnsafe(0));
  const project = {
    id: projectId,
    title: "Apple Messages",
    workspaceRoot: "imessage://",
    defaultModelSelection: null,
    scripts: [],
    archivedAt: null,
    createdAt: epoch,
    updatedAt: epoch,
  };
  const chat = (number: number, title: string) => {
    const at = DateTime.makeUnsafe(number * 1000);
    return {
      ...v2ThreadShell,
      id: ThreadId.make(`conversation:apple:${number}`),
      projectId,
      title,
      updatedAt: at,
      latestUserMessageAt: at,
    };
  };
  return Story.make({ name: "chat-list-changes", hosts: [box] })(
    Story.Client.registerBearer(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    Story.do("send a whole list and then one change", (state) =>
      Effect.gen(function* () {
        const shellStream = yield* recordRpcStream(
          state.host(box),
          ORCHESTRATION_V2_WS_METHODS.subscribeShell,
          { encode: encodeShellStreamItem },
        );
        const shells = Context.get(state.runtimeContext(), EnvironmentShells.EnvironmentShells);
        yield* shells.changes(box.environmentId).pipe(Stream.runDrain, Effect.forkScoped);
        const subscription = yield* shellStream.take();
        expect(subscription.input).toMatchObject({ conversationChanges: true });
        const titles = (count: number) =>
          shells.changes(box.environmentId).pipe(
            Stream.map((current) =>
              (Option.getOrUndefined(current.snapshot)?.threads ?? [])
                .map((thread) => thread.title)
                .sort(),
            ),
            Stream.filter((listed) => listed.length === count),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        subscription.send(
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, threads: [v2ThreadShell] } },
          { kind: "synchronized" },
          {
            kind: "synchronized",
            conversations: { project, threads: [chat(1, "Ada"), chat(2, "Ben"), chat(3, "Cy")] },
          },
        );
        expect(yield* titles(4)).toEqual(["Ada", "Ben", "Cy", v2ThreadShell.title].sort());
        subscription.send({
          kind: "synchronized",
          conversations: {
            project,
            threads: [chat(1, "Ada Lovelace")],
            removed: [ThreadId.make("conversation:apple:2")],
          },
        });
        expect(yield* titles(3)).toEqual(["Ada Lovelace", "Cy", v2ThreadShell.title].sort());
      }),
    ),
  );
});
