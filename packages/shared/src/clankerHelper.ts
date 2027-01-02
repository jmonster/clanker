import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * Listens to iCloud Keychain through Clanker's signed Mac program. Emits every kind of item that
 * the user's devices share at first, and then each one that changes, here or on another device.
 */
export const watchSharedItems = (helper: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(helper, ["watch"], {
          shell: false,
          // It ends when its input does, so it can't outlive this program.
          stdin: { stream: Stream.never },
          stderr: "ignore",
        }),
      );
      return child.stdout.pipe(Stream.decodeText(), Stream.splitLines);
    }),
  ).pipe(
    Stream.concat(Stream.fail("Clanker's Mac helper stopped listening to iCloud Keychain.")),
    Stream.tapError((cause) => Effect.logWarning(cause)),
    Stream.retry(
      Schedule.exponential("1 second").pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, Duration.minutes(1))),
        ),
      ),
    ),
    Stream.orDie,
  );
