import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createSdkError, definePlugin, digestStructured, ErrorCode, type Plugin } from "@aicr/plugin-sdk";
import { readAndValidateManifestFile } from "@aicr/plugin-sdk/manifest";
import { Ajv2020 } from "ajv/dist/2020.js";

/** Hash the directory contents, including files imported only by extension code. */
function packageDigest(root: string): string {
  const files: [path: string, digest: string][] = [];
  const visit = (relative: string) => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = join(root, path);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push([path, createHash("sha256").update(readFileSync(absolute)).digest("hex")]);
      else throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_artifact_non_regular_file", { args: { path } });
    }
  };
  if (!lstatSync(root).isDirectory()) throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_artifact_not_directory");
  visit("");
  files.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `sha256:${digestStructured(files)}`;
}

export function readPluginArtifact(packageRoot: string) {
  const root = resolve(packageRoot);
  const digest = packageDigest(root);
  const { manifest, files } = readAndValidateManifestFile(root);
  return { root, digest, manifest, files };
}

export function validateArtifactConfig(
  artifact: ReturnType<typeof readPluginArtifact>,
  config: Readonly<Record<string, unknown>>,
): void {
  const schemaPath = artifact.files.configSchemaPath;
  if (schemaPath) {
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Parameters<typeof ajv.compile>[0];
    const check = ajv.compile(schema);
    if (!check(config)) throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_config_schema_mismatch", {
      args: { pluginId: artifact.manifest.id, fields: check.errors?.map(({ instancePath }) => instancePath).join(",") ?? "" },
    });
  } else if (Object.keys(config).length) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_config_schema_missing", { args: { pluginId: artifact.manifest.id } });
  }
}

export function prepareTrustedPlugin(
  artifact: ReturnType<typeof readPluginArtifact>,
  config: Readonly<Record<string, unknown>>,
): Plugin<Record<string, unknown>> {
  validateArtifactConfig(artifact, config);
  return definePlugin({
    async activate(context) {
      // Only the host calls this after it has matched the deployment lock and scope.
      if (packageDigest(artifact.root) !== artifact.digest) {
        throw createSdkError(ErrorCode.VersionMismatch, "errors.plugin_digest_mismatch", { args: { pluginId: artifact.manifest.id } });
      }
      const { default: plugin } = await import(pathToFileURL(artifact.files.entryPath).href) as { default?: Plugin<Record<string, unknown>> };
      if (!plugin || typeof plugin.activate !== "function") throw createSdkError(ErrorCode.InvalidContract, "errors.plugin_missing_default_export");
      await plugin.activate(context);
    },
  });
}
