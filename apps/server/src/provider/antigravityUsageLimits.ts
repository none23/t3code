import type {
  AntigravitySettings,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type {
  AntigravityExecutable,
  AntigravityInstallationError,
} from "./AntigravityInstallation.ts";

// 1.5.1 is T3's minimum supported ACP runtime and handles `-p /usage` locally without a model turn.
const MIN_USAGE_CLI_VERSION = "1.5.1";
const VERSION_CHECK_TIMEOUT = "5 seconds";
const USAGE_PRINT_TIMEOUT_ARG = "20s";
const USAGE_COMMAND_TIMEOUT = "25 seconds";
const PROBE_COOLDOWN_MS = 15_000;
const MAX_VERSION_OUTPUT_BYTES = 4_096;
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;
const MAX_USAGE_STDERR_BYTES = 32 * 1024;

const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);

const REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

const CliBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});

const CliGroup = Schema.Struct({
  name: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(CliBucket)),
});

const CliUsageEnvelope = Schema.Struct({
  status: Schema.String,
  error: Schema.optional(Schema.String),
  command: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      data: Schema.optional(
        Schema.Struct({
          groups: Schema.optional(Schema.Array(CliGroup)),
          buckets: Schema.optional(Schema.Array(CliBucket)),
        }),
      ),
    }),
  ),
});

const decodeCliUsageEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(CliUsageEnvelope));

const TokenIdentity = Schema.Struct({
  id_token_email: Schema.optional(Schema.String),
});
const decodeTokenIdentity = Schema.decodeUnknownEffect(Schema.fromJsonString(TokenIdentity));

export function parseAntigravityCliVersion(output: string): string | undefined {
  const match = /(?:^|[^\d.])v?(\d+\.\d+\.\d+)/.exec(output.trim());
  return match?.[1];
}

function resolveResetTime(
  bucket: typeof CliBucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  if (!bucket.reset_time) return undefined;
  const parsed = DateTime.make(bucket.reset_time);
  if (Option.isNone(parsed)) return undefined;
  const epochMs = DateTime.toEpochMillis(parsed.value);
  // Untouched buckets can report epoch 0 (1970-01-01T00:00:00Z) or a rolling full-window reset.
  if (epochMs <= 0) return undefined;
  const untouched =
    bucket.remaining_fraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(epochMs - requestedAt - windowDurationMins * 60_000) <= 60_000;
  return untouched ? undefined : DateTime.formatIso(parsed.value);
}

function quotaWindow(
  id: string,
  label: string,
  bucket: typeof CliBucket.Type,
  requestedAt: number,
  kind: ServerProviderUsageWindow["kind"],
  windowDurationMins?: number,
): ServerProviderUsageWindow | undefined {
  if (bucket.remaining_fraction === undefined || !Number.isFinite(bucket.remaining_fraction)) {
    return undefined;
  }
  const resetsAt = resolveResetTime(bucket, windowDurationMins, requestedAt);
  return {
    id,
    label,
    kind,
    usedPercent: (1 - Math.max(0, Math.min(1, bucket.remaining_fraction))) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

export function antigravityCliUsageWindows(
  envelope: typeof CliUsageEnvelope.Type,
  requestedAt: number,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (
    envelope.status !== "SUCCESS" ||
    envelope.command?.name !== "usage" ||
    !envelope.command.data
  ) {
    return [];
  }
  const { data } = envelope.command;
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = data.groups?.some((group) => group.buckets?.length)
    ? data.groups
    : [{ name: undefined, buckets: data.buckets }];
  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      const family = bucket.id.startsWith("gemini-argon-")
        ? group.name?.trim() || "Gemini Argon"
        : bucket.id.startsWith("gemini-carbon-")
          ? group.name?.trim() || "Gemini Carbon"
          : bucket.id.startsWith("gemini-")
            ? "Gemini"
            : bucket.id.startsWith("3p-")
              ? "Claude & GPT (shared)"
              : group.name?.trim() || bucket.id;
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
      const window = quotaWindow(
        bucket.id,
        `${family} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.name?.trim() || "Quota"}`,
        bucket,
        requestedAt,
        weekly ? "weekly" : session ? "session" : "other",
        windowDurationMins,
      );
      if (window) windows.set(window.id, window);
    }
  }
  return [...windows.values()];
}

function buildCliEnvironment(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly caBundlePath?: string | undefined;
}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) environment[key] = value;
  }
  return {
    ...environment,
    ...(input.caBundlePath !== undefined &&
    input.baseEnv.SSL_CERT_FILE === undefined &&
    input.baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: input.caBundlePath }
      : {}),
    HOME: input.homeDir,
    ...(input.platform === "win32" ? { USERPROFILE: input.homeDir } : {}),
    // Force file-based credential storage so the CLI reads the staged profile token, never the OS keyring.
    SSH_CONNECTION: input.baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

const detectLinuxCaBundle = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
) {
  if (platform !== "linux") return undefined;
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (
      candidate &&
      path.isAbsolute(candidate) &&
      (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return candidate;
    }
  }
  return undefined;
});

const runCliCommand = Effect.fnUntraced(function* (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly executablePath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly timeout: "5 seconds" | "25 seconds";
}) {
  return yield* Effect.gen(function* () {
    const child = yield* input.spawner.spawn(
      ChildProcess.make(input.executablePath, input.args, {
        cwd: input.cwd,
        env: input.env,
        extendEnv: false,
        shell: false,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: input.maxStdoutBytes }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: input.maxStderrBytes }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return {
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: Number(exitCode),
    };
  }).pipe(Effect.scoped, Effect.timeoutOption(input.timeout));
});

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly acquireExecutable: Effect.Effect<
    AntigravityExecutable,
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const baseEnv = input.baseEnv ?? process.env;
  const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
  const tokenPath = path.join(acpDirectory, "antigravity-oauth-token");
  const settingsPath = path.join(acpDirectory, "settings.json");

  const readCredentialFingerprint = Effect.fnUntraced(function* () {
    const raw = yield* fs.readFileString(tokenPath).pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) return undefined;
    const identity = yield* decodeTokenIdentity(raw).pipe(Effect.orElseSucceed(() => undefined));
    const email = identity?.id_token_email?.trim().toLowerCase();
    if (!email) return undefined;
    const hash = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(`google-email\0${email}`),
    );
    return Hex.encode(hash);
  });

  let generation = 0;
  let cached:
    | {
        readonly generation: number;
        readonly readAt: number;
        readonly limits: ServerProviderUsageLimits;
      }
    | undefined;

  const resolveCliVersion = Effect.fnUntraced(function* (
    executable: AntigravityExecutable,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    if (executable.version !== null) {
      return parseAntigravityCliVersion(executable.version);
    }
    const result = yield* runCliCommand({
      spawner,
      executablePath: executable.executablePath,
      args: ["--version"],
      cwd,
      env,
      maxStdoutBytes: MAX_VERSION_OUTPUT_BYTES,
      maxStderrBytes: MAX_VERSION_OUTPUT_BYTES,
      timeout: VERSION_CHECK_TIMEOUT,
    }).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(result) || result.value.exitCode !== 0) return undefined;
    return parseAntigravityCliVersion(result.value.stdout);
  });

  const probe = Effect.fn("AntigravityUsageProbe.probe")(function* () {
    const startedGeneration = generation;
    const nowMs = yield* Clock.currentTimeMillis;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    if (
      cached !== undefined &&
      cached.generation === startedGeneration &&
      nowMs - cached.readAt < PROBE_COOLDOWN_MS
    ) {
      return cached.limits;
    }
    if (!(yield* fs.exists(tokenPath).pipe(Effect.orElseSucceed(() => false)))) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Sign in with Google to see Antigravity limits.",
      });
    }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const executable = yield* input.acquireExecutable;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-usage-" });
        const cliDir = path.join(tempHome, ".gemini", "antigravity-cli");
        yield* fs.makeDirectory(cliDir, { recursive: true, mode: 0o700 });
        if (platform !== "win32") {
          yield* fs.chmod(cliDir, 0o700);
        }
        const stagedToken = path.join(cliDir, "antigravity-oauth-token");
        yield* fs.copyFile(tokenPath, stagedToken);
        if (platform !== "win32") {
          yield* fs.chmod(stagedToken, 0o600);
        }
        if (yield* fs.exists(settingsPath).pipe(Effect.orElseSucceed(() => false))) {
          yield* fs.copyFile(settingsPath, path.join(cliDir, "settings.json"));
        }

        const caBundlePath = yield* detectLinuxCaBundle(fs, path, platform, baseEnv);
        const env = buildCliEnvironment({ baseEnv, homeDir: tempHome, platform, caBundlePath });

        const version = yield* resolveCliVersion(executable, tempHome, env);
        if (version === undefined || compareSemverVersions(version, MIN_USAGE_CLI_VERSION) < 0) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: `Update Antigravity CLI to ${MIN_USAGE_CLI_VERSION} or newer to read usage limits.`,
          });
        }

        const requestedAt = yield* Clock.currentTimeMillis;
        const result = yield* runCliCommand({
          spawner,
          executablePath: executable.executablePath,
          args: [
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            USAGE_PRINT_TIMEOUT_ARG,
          ],
          cwd: tempHome,
          env,
          maxStdoutBytes: MAX_USAGE_STDOUT_BYTES,
          maxStderrBytes: MAX_USAGE_STDERR_BYTES,
          timeout: USAGE_COMMAND_TIMEOUT,
        });

        if (Option.isNone(result)) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Antigravity CLI timed out while reading usage limits.",
          });
        }

        const { stdout, stderr, exitCode } = result.value;
        const combined = `${stdout}\n${stderr}`;
        if (/authentication required/i.test(combined)) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message:
              "Antigravity's saved sign-in has expired. Start an Antigravity turn to renew it, then refresh limits.",
          });
        }
        if (exitCode !== 0) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Could not read Antigravity usage limits from the Antigravity CLI.",
          });
        }

        const envelope = yield* decodeCliUsageEnvelope(stdout.trim());
        const windows = antigravityCliUsageWindows(envelope, requestedAt);
        if (windows.length === 0) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: envelope.error?.trim() || "Antigravity CLI did not report any quota windows.",
          });
        }

        const credentialFingerprint = yield* readCredentialFingerprint();
        const limits: ServerProviderUsageLimits = {
          ...makeUsageLimits({ checkedAt, windows }),
          ...(credentialFingerprint ? { credentialFingerprint } : {}),
        };
        if (generation === startedGeneration) {
          cached = {
            generation: startedGeneration,
            readAt: yield* Clock.currentTimeMillis,
            limits,
          };
        }
        return limits;
      }),
    ).pipe(
      Effect.orElseSucceed(() =>
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Could not read Antigravity usage limits from the Antigravity CLI.",
        }),
      ),
    );
  });

  const clear = Effect.sync(() => {
    generation += 1;
    cached = undefined;
  });

  return { probe: probe(), clear };
});
