# Embedded Pi SDK probe

This is the executable A01 probe for the [refactor plan](../../../../Plan.md). The
private manifest and npm lock capture the SDK, four release plugins, runtime
peers, distribution integrity and platform-specific dependencies.

Run the following from the repository root with the Node version in the root
manifest, npm and Git. Use a dedicated staging directory for each installation.
The install leaves lifecycle scripts disabled. Once staged, the probe needs
only loopback HTTP. On Linux, it can be run in the target Node container with
`--network none` and the fixture staging directory mounted writable.

```powershell
$piProbeStage = Join-Path (Resolve-Path .).Path 'build/tmp/review-refactor-a01-fixture'
New-Item -ItemType Directory -Force -Path $piProbeStage,build/logs/review-refactor-a01 | Out-Null
Copy-Item -LiteralPath 'packages/agents/probes/pi/package.json','packages/agents/probes/pi/package-lock.json' -Destination $piProbeStage
npm.cmd ci --prefix $piProbeStage --cache "$piProbeStage/npm-cache" --ignore-scripts --strict-peer-deps --no-audit --no-fund
if ($LASTEXITCODE) { exit $LASTEXITCODE }
node packages/agents/probes/pi/run.mjs $piProbeStage | Tee-Object -FilePath build/logs/review-refactor-a01/probe.jsonl
if ($LASTEXITCODE) { exit $LASTEXITCODE }
```

On POSIX, use `npm` in place of `npm.cmd`, and use the same stage and arguments.
Pass profile names after the staging directory to run a subset. Profiles are
`empty`, `upstream` (the SDK's shipped hello tool), each of the four package
names, `default`, `onDemand`, `foreground` and `background`. The worker
receives a temporary home, a fixed Git fixture, a
deliberately unreachable npm registry, and the recorded model's loopback URL.

Each JSONL row records package manifests, resolved extension paths, SDK
events, model-request summaries, and observed child-process launches. The
first-request token estimate divides the serialized message/tool lengths by
four and rounds up. Each profile uses the same fixture revision and messages.
The recording endpoint returns synthetic usage. The foreground and background
profiles assert a child model request and the return of its unique marker to
the parent. See the [A01 handoff](../../../../docs/ai/sources/builtin-agent.md#a01-探针实测)
for the remaining production acceptance.
