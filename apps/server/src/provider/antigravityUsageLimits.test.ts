import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  antigravityCliUsageWindows,
  makeAntigravityUsageProbe,
  parseAntigravityCliVersion,
} from "./antigravityUsageLimits.ts";

const sampleUsageJson = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t95%\t2026-12-04T05:57:36Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.94,
              reset_time: "2026-12-04T05:57:36Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit.",
              window: "5h",
              remaining_fraction: 0.8,
              reset_time: "2026-11-30T15:17:14Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const makeFakeHandle = (stdout: string, stderr: string, exitCode: number) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1234),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: undefined as never,
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.make(new TextEncoder().encode(stderr)),
    all: Stream.empty,
    getInputFd: () => undefined as never,
    getOutputFd: () => Stream.empty,
  });

const envString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(HostProcess.Platform, "linux"),
);

describe("antigravityUsageLimits (CLI)", () => {
  it("parses version strings from agy --version", () => {
    expect(parseAntigravityCliVersion("1.5.15\n")).toBe("1.5.15");
    expect(parseAntigravityCliVersion("agy v1.5.1-beta.1")).toBe("1.5.1");
    expect(parseAntigravityCliVersion("unknown")).toBeUndefined();
  });

  it("maps structured CLI usage buckets and omits epoch-0 or rolling untouched resets", () => {
    const requestedAt = Date.parse("2026-11-30T10:00:00Z");
    const windows = antigravityCliUsageWindows(
      {
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    window: "5h",
                    remaining_fraction: 0.75,
                    reset_time: "2026-11-30T15:00:00Z",
                  },
                  {
                    id: "gemini-weekly",
                    window: "weekly",
                    remaining_fraction: 1,
                    reset_time: "2026-12-07T10:00:00Z",
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    id: "3p-5h",
                    window: "5h",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z",
                  },
                  {
                    id: "disabled-bucket",
                    window: "5h",
                    remaining_fraction: 0.5,
                    disabled: true,
                  },
                ],
              },
            ],
          },
        },
      },
      requestedAt,
    );

    expect(windows).toEqual([
      {
        id: "gemini-5h",
        label: "Gemini · 5-hour",
        kind: "session",
        usedPercent: 25,
        resetsAt: "2026-11-30T15:00:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        kind: "weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      },
      {
        id: "3p-5h",
        label: "Claude & GPT (shared) · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
    ]);
  });

  it.effect(
    "returns unsupported without spawning when auth method is API key or token is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-usage-test-",
        });
        const spawned = yield* Ref.make(0);
        const spawner = ChildProcessSpawner.make(() =>
          Ref.update(spawned, (n) => n + 1).pipe(Effect.as(makeFakeHandle("", "", 0))),
        );

        const apiKeyProbe = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "gemini-api-key",
          acquireExecutable: Effect.succeed({
            executablePath: "/fake/agy",
            source: "managed",
            version: "1.5.15",
            managedVersionDirectory: null,
          }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        expect((yield* apiKeyProbe.probe).unavailable?.reason).toBe("unsupported");

        const signedOutProbe = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          acquireExecutable: Effect.succeed({
            executablePath: "/fake/agy",
            source: "managed",
            version: "1.5.15",
            managedVersionDirectory: null,
          }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        expect((yield* signedOutProbe.probe).unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
        expect(yield* Ref.get(spawned)).toBe(0);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses to run -p /usage when CLI version is below 1.5.1", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-agy-usage-old-",
      });
      const acpDir = path.join(profileDirectory, "antigravity-acp");
      yield* fs.makeDirectory(acpDir, { recursive: true });
      yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "{}");

      const commands = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag === "StandardCommand") {
            const args = command.args.map(String);
            yield* Ref.update(commands, (list) => [...list, args]);
            if (args[0] === "--version") {
              return makeFakeHandle("1.1.0\n", "", 0);
            }
          }
          return makeFakeHandle("", "", 1);
        }),
      );

      const probe = yield* makeAntigravityUsageProbe({
        profileDirectory,
        authMethod: "oauth-personal",
        acquireExecutable: Effect.succeed({
          executablePath: "/fake/agy",
          source: "path",
          version: null,
          managedVersionDirectory: null,
        }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const result = yield* probe.probe;
      expect(result.unavailable?.reason).toBe("unsupported");
      expect(yield* Ref.get(commands)).toEqual([["--version"]]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "stages token into isolated temp HOME, parses CLI JSON, and respects cooldown and clear",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-usage-ok-",
        });
        const acpDir = path.join(profileDirectory, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), '{"token":"ok"}');
        yield* fs.writeFileString(
          path.join(acpDir, "settings.json"),
          '{"auth":{"type":"oauth-personal"}}',
        );

        const seenCalls = yield* Ref.make<
          ReadonlyArray<{
            readonly args: ReadonlyArray<string>;
            readonly stagedToken: string | undefined;
            readonly disableAutoUpdate: string | undefined;
            readonly sshConnection: string | undefined;
          }>
        >([]);
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") return makeFakeHandle("", "", 1);
            const homeDir = envString(command.options.env?.HOME) ?? "";
            const stagedPath = path.join(
              homeDir,
              ".gemini",
              "antigravity-cli",
              "antigravity-oauth-token",
            );
            const stagedToken = yield* fs
              .readFileString(stagedPath)
              .pipe(Effect.orElseSucceed(() => undefined));
            yield* Ref.update(seenCalls, (list) => [
              ...list,
              {
                args: command.args.map(String),
                stagedToken,
                disableAutoUpdate: envString(command.options.env?.AGY_CLI_DISABLE_AUTO_UPDATE),
                sshConnection: envString(command.options.env?.SSH_CONNECTION),
              },
            ]);
            return makeFakeHandle(sampleUsageJson, "", 0);
          }),
        );

        const probe = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          acquireExecutable: Effect.succeed({
            executablePath: "/fake/agy",
            source: "managed",
            version: "1.5.15",
            managedVersionDirectory: null,
          }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const first = yield* probe.probe;
        expect(first.unavailable).toBeUndefined();
        expect(first.windows).toMatchObject([
          { id: "3p-5h", label: "Claude & GPT (shared) · 5-hour", usedPercent: 0 },
          { id: "gemini-5h", label: "Gemini · 5-hour", usedPercent: expect.closeTo(20, 5) },
          { id: "3p-weekly", label: "Claude & GPT (shared) · Weekly", usedPercent: 0 },
          { id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: expect.closeTo(6, 5) },
        ]);

        // Second call within 15s cooldown returns cached limits without respawning agy.
        yield* probe.probe;
        expect((yield* Ref.get(seenCalls)).length).toBe(1);

        // Clearing cache forces a fresh probe immediately.
        yield* probe.clear;
        yield* probe.probe;
        expect((yield* Ref.get(seenCalls)).length).toBe(2);

        // Advancing past cooldown allows another read.
        yield* TestClock.adjust("16 seconds");
        yield* probe.probe;
        expect((yield* Ref.get(seenCalls)).length).toBe(3);

        const firstCall = (yield* Ref.get(seenCalls))[0];
        expect(firstCall?.args).toEqual([
          "-p",
          "/usage",
          "--output-format",
          "json",
          "--print-timeout",
          "20s",
        ]);
        expect(firstCall?.stagedToken).toBe('{"token":"ok"}');
        expect(firstCall?.disableAutoUpdate).toBe("true");
        expect(firstCall?.sshConnection).toBeTruthy();
        expect(first.credentialFingerprint).toBeUndefined();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("derives a stable credentialFingerprint from id_token_email across environments", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeFakeHandle(sampleUsageJson, "", 0)),
      );

      const makeProfileProbe = (email: string) =>
        Effect.gen(function* () {
          const profileDirectory = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-agy-usage-fp-",
          });
          const acpDir = path.join(profileDirectory, "antigravity-acp");
          yield* fs.makeDirectory(acpDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(acpDir, "antigravity-oauth-token"),
            JSON.stringify({ id_token_email: email, token: { access_token: "unused" } }),
          );
          return yield* makeAntigravityUsageProbe({
            profileDirectory,
            authMethod: "oauth-personal",
            acquireExecutable: Effect.succeed({
              executablePath: "/fake/agy",
              source: "managed",
              version: "1.5.15",
              managedVersionDirectory: null,
            }),
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        });

      const first = yield* (yield* makeProfileProbe("User@Example.com")).probe;
      const second = yield* (yield* makeProfileProbe("  user@example.com  ")).probe;
      const other = yield* (yield* makeProfileProbe("other@example.com")).probe;

      expect(first.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(second.credentialFingerprint).toBe(first.credentialFingerprint);
      expect(other.credentialFingerprint).not.toBe(first.credentialFingerprint);
    }).pipe(Effect.provide(layerTest)),
  );
});
