import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), "utf8");
}

describe("deploy assets", () => {
  it.each(["exact_retirement", "stale_or_unverified", "foreign_data", "image_and_container_guards", "root_and_manifest", "engine_arguments"])(
    "checks release retention with an isolated Podman fixture: %s", (scenario) => {
      const script = readRepoFile("deploy/deploy.sh");
      expect(script).toContain("exec python3 -I -B deploy/retain.py");
      expect(script.indexOf("exec python3 -I -B deploy/retain.py")).toBeLessThan(script.indexOf("ensure_writable_tree()"));
      execFileSync(process.platform === "win32" ? "python" : "python3",
        ["-I", "-B", "packages/cli/test/deploy-retention.py", "Retention.test_" + scenario], { cwd: repoRoot, stdio: "pipe" });
    },
  );

  it("scopes Podman storage-driver arguments away from Docker engine runs", () => {
    const script = readRepoFile("deploy/deploy.sh");

    expect(script).toContain('ENGINE_BASENAME="$(basename "$ENGINE_CMD")"');
    expect(script).toContain('if [ "$ENGINE_BASENAME" = "podman" ]; then');
    expect(script).toContain("ENGINE_ARGS=(--storage-driver=overlay)");
    expect(script).toContain('if ! "$ENGINE_CMD" "${ENGINE_ARGS[@]}" ps >/dev/null 2>&1; then');
    expect(script).toContain('"$ENGINE_CMD" "${ENGINE_ARGS[@]}" build');
    expect(script).toContain('"$ENGINE_CMD" "${ENGINE_ARGS[@]}" run -d');
    expect(script).toContain('"$ENGINE_CMD" "${ENGINE_ARGS[@]}" exec');
    expect(script).toContain('"$ENGINE_CMD" "${ENGINE_ARGS[@]}" ps --filter');
    expect(script).not.toContain("$ENGINE_CMD $SD_FLAG");
  });

  it("auto-detects a host-side 3128 proxy for build and download steps", () => {
    const script = readRepoFile("deploy/deploy.sh");

    expect(script).toContain("DEFAULT_BUILD_PROXY_PORT=3128");
    expect(script).toContain('BUILD_PROXY_SOURCE="auto-detected host port ${DEFAULT_BUILD_PROXY_PORT}"');
    expect(script).toContain('run_with_build_proxy curl -fsSL -o /tmp/docker.tgz "$DOCKER_TGZ_URL"');
    expect(script).toContain('run_with_build_proxy "$ENGINE_CMD" "${ENGINE_ARGS[@]}" build');
    expect(script).toContain('BUILD_NETWORK_MODE="host"');
    expect(script).toContain('BUILD_ARGS+=(--http-proxy=true)');
    expect(script).toContain('BUILD_ARGS+=(--build-arg "HTTP_PROXY=${BUILD_HTTP_PROXY}" --build-arg "http_proxy=${BUILD_HTTP_PROXY}")');

    // A wildcard listener (e.g. *:3128) may refuse the container bridge subnet;
    // it always accepts loopback, which the build reaches via --network=host.
    const wildcardCaseIndex = script.indexOf('"*"|"0.0.0.0"|"::")');
    expect(wildcardCaseIndex).toBeGreaterThan(-1);
    expect(script.slice(wildcardCaseIndex, wildcardCaseIndex + 500)).toContain('host_value="127.0.0.1"');
  });

  it("removes the optional Docker CLI placeholder from runtime images when it is empty", () => {
    const dockerfile = readRepoFile("deploy/Dockerfile");

    expect(dockerfile).toContain("COPY deploy/docker-static /usr/local/bin/docker");
    expect(dockerfile).toContain("if [ -s /usr/local/bin/docker ]; then chmod +x /usr/local/bin/docker; else rm -f /usr/local/bin/docker; fi");
  });

  it("ships cloud-native and Podman socket client tooling", () => {
    const dockerfile = readRepoFile("deploy/Dockerfile");
    const script = readRepoFile("deploy/deploy.sh");

    expect(dockerfile).toContain("ARG KUBERNETES_APT_REPO_BASE=https://pkgs.k8s.io/core:/stable:");
    expect(dockerfile).toContain("ARG KUBERNETES_APT_REPO_VERSION=v1.37");
    expect(dockerfile).toContain("ARG HELM_APT_REPO=https://packages.buildkite.com/helm-linux/helm-debian/any/");
    expect(dockerfile).toContain("ARG YQ_VERSION=v4.54.3");
    expect(dockerfile).toContain("ARG TGREP_VERSION=v1.2.7");
    expect(dockerfile).toContain("install -m 0755 tgrep-pkg/tgrep /usr/local/bin/tgrep;");
    expect(dockerfile).toContain("  kubectl \\");
    expect(dockerfile).toContain("  helm \\");
    expect(dockerfile).toContain("  podman \\");
    expect(dockerfile).toContain("  buildah \\");
    expect(dockerfile).toContain("  skopeo \\");
    expect(dockerfile).toContain("/usr/local/bin/yq");
    expect(script).toContain('-e "CONTAINER_HOST=unix://$PODMAN_SOCK"');
    expect(script).toContain("--build-arg \"KUBERNETES_APT_REPO_BASE=${KUBERNETES_APT_REPO_BASE}\"");
  });

  it("downloads and extracts the versioned Difftastic asset for each Linux target", () => {
    const dockerfile = readRepoFile("deploy/Dockerfile");
    expect(dockerfile).toContain("difft_target=x86_64-unknown-linux-musl");
    expect(dockerfile).toContain("difft_target=aarch64-unknown-linux-gnu");
    expect(dockerfile).toContain('difft_archive="difft-${DIFFTASTIC_VERSION}-${difft_target}.tar.gz"');
    expect(dockerfile).toContain('gh_dl Wilfred/difftastic "${DIFFTASTIC_VERSION}" "${difft_archive}"');
    expect(dockerfile).toContain('tar xzf "${difft_archive}" -C difft-pkg');
  });

  it("creates the node user without assuming uid or gid 1000 are free", () => {
    const dockerfile = readRepoFile("deploy/Dockerfile");

    expect(dockerfile).toContain("if getent group 1000 >/dev/null; then groupadd node; else groupadd --gid 1000 node; fi;");
    expect(dockerfile).toContain("if getent passwd 1000 >/dev/null; then useradd --gid node --create-home --shell /bin/bash node; else useradd --uid 1000 --gid node --create-home --shell /bin/bash node; fi;");
  });

  it("rewrites Debian apt sources before the first apt update and derives the security mirror", () => {
    const dockerfile = readRepoFile("deploy/Dockerfile");

    const buildStage = dockerfile.split("# ---------- Runtime stage ----------")[0] ?? dockerfile;
    const mirrorSwitchIndex = buildStage.indexOf('MIRROR="${APT_MIRROR:-${APK_MIRROR:-}}"; \\');
    const noninteractiveIndex = buildStage.indexOf("export DEBIAN_FRONTEND=noninteractive; \\");
    const firstAptUpdateIndex = buildStage.indexOf("apt-get update; \\");
    const securityRuleIndex = buildStage.indexOf("s|http://deb.debian.org/debian-security|${MIRROR}-security|g");
    const mainRuleIndex = buildStage.indexOf("s|http://deb.debian.org/debian|${MIRROR}|g");

    expect(dockerfile).toContain("COPY deploy/extra-ca/ /usr/local/share/ca-certificates/");
    expect(dockerfile).toContain('MIRROR="${MIRROR%/}"; \\');
    expect(dockerfile).toContain("/etc/apt/sources.list.d/debian.sources");
    expect(dockerfile).toContain("s|http://deb.debian.org/debian-security|${MIRROR}-security|g");
    expect(dockerfile).toContain("s|https://deb.debian.org/debian-security|${MIRROR}-security|g");
    expect(dockerfile).toContain("s|http://deb.debian.org/debian|${MIRROR}|g");
    expect(dockerfile).toContain("s|https://deb.debian.org/debian|${MIRROR}|g");
    expect(dockerfile).not.toContain("ubuntu.sources");
    expect(dockerfile).not.toContain("ports.ubuntu.com");
    expect(securityRuleIndex).toBeGreaterThan(-1);
    expect(mainRuleIndex).toBeGreaterThan(-1);
    expect(securityRuleIndex).toBeLessThan(mainRuleIndex);
    expect(mirrorSwitchIndex).toBeGreaterThan(-1);
    expect(noninteractiveIndex).toBeGreaterThan(-1);
    expect(firstAptUpdateIndex).toBeGreaterThan(-1);
    expect(mirrorSwitchIndex).toBeLessThan(firstAptUpdateIndex);
    expect(noninteractiveIndex).toBeLessThan(firstAptUpdateIndex);
    expect(dockerfile).toContain("export DEBIAN_FRONTEND=noninteractive; \\");
    expect(dockerfile).toContain("export DEBCONF_NONINTERACTIVE_SEEN=true; \\");
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends ca-certificates; \\");
    expect(dockerfile).toContain("update-ca-certificates; \\");
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends \\\n  apt-transport-https \\\n  ca-certificates \\\n  curl \\\n  gnupg; \\");
  });

  it("ships built server runtime without legacy monolith scripts", () => {
    const dockerfile = readRepoFile("deploy/Dockerfile");

    expect(dockerfile).toContain("COPY --from=build --chown=node:node /app/packages/server/dist ./packages/server/dist");
    expect(dockerfile).not.toContain("/app/packages/server/scripts");
  });

  it("copies plugin platform core packages and plugins into the runtime image without retired legacy packages", () => {
    const dockerfile = readRepoFile("deploy/Dockerfile");

    expect(dockerfile).toContain("&& mkdir -p packages/eval/node_modules packages/plugin-sdk/node_modules packages/plugin-host/node_modules");
    expect(dockerfile).toContain("COPY --from=build --chown=node:node /app/plugins ./plugins");
    expect(dockerfile).toContain("COPY --from=build --chown=node:node /app/packages/plugin-sdk/dist ./packages/plugin-sdk/dist");
    expect(dockerfile).toContain("COPY --from=build --chown=node:node /app/packages/eval/node_modules ./packages/eval/node_modules");
    expect(dockerfile).toContain('CMD ["serve", "--config", "/app/config.yaml", "--data-dir", "/app/data", "--host", "0.0.0.0", "--port", "8080"]');
    expect(dockerfile).not.toContain("/app/packages/core/");
    expect(dockerfile).not.toContain("/app/packages/sandbox/");
  });
});
