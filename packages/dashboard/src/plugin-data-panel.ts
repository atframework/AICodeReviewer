import type { AdminContributionView, AdminPluginDataOperation, AdminPluginDataPreview } from "@aicr/plugin-sdk/browser";

export function mountPluginDataPanel(root: HTMLElement, options: {
  readonly request: (path: string, signal: AbortSignal, data?: object) => Promise<Response>;
  readonly t: (key: string) => string;
  readonly summarize: (key: string, data: Readonly<Record<string, string>>) => string;
}) {
  const status = root.querySelector<HTMLElement>("[data-plugin-status]")!;
  const list = root.querySelector<HTMLElement>("[data-plugin-instances]")!;
  const preview = root.querySelector<HTMLElement>("[data-plugin-preview]")!;
  const { request, t, summarize } = options;
  let controller: AbortController | undefined;

  function clear() {
    controller?.abort();
    status.textContent = t("plugins.workspace_access");
    list.replaceChildren();
    preview.replaceChildren();
  }

  function showError(error: unknown) {
    const code = typeof error === "number" ? error
      : (error && typeof error === "object" && "status" in error && typeof (error as { status?: unknown }).status === "number")
        ? (error as { status: number }).status : 0;
    if (code === 409) preview.replaceChildren();
    status.textContent = t(code === 401 || code === 403 ? "status.denied" :
      code === 409 ? "status.conflict" : "plugins.request_error");
  }

  async function load(workspace: string) {
    clear();
    controller = new AbortController();
    const signal = controller.signal;
    const path = `/api/admin/workspaces/${encodeURIComponent(workspace)}/plugin-data`;
    const action = root.dataset["pluginData"];
    try {
      const response = await request("/api/admin/plugins", signal);
      const { plugins } = await response.json() as { readonly plugins: readonly AdminContributionView[] };
      if (signal.aborted) return;
      const installed = plugins.filter(({ installationId }) => installationId);
      status.textContent = installed.length ? "" : t("plugins.workspace_empty");
      for (const plugin of installed) {
        const item = document.createElement("li");
        const instance = `${plugin.pluginId} · ${plugin.instanceId ?? plugin.installationId}`;
        item.textContent = instance;
        const uninstall = plugin.actions.find(({ id }) => action === id);
        if (uninstall && plugin.installationId) {
          const launch = document.createElement("button");
          launch.type = "button";
          launch.textContent = t(uninstall.labelKey);
          launch.onclick = async () => {
            const dialog = document.createElement("div");
            preview.replaceChildren(dialog);
            try {
              const result = await request(`${path}/preview`, signal, { action, installationId: plugin.installationId });
              const plan = await result.json() as AdminPluginDataPreview;
              if (signal.aborted || !dialog.isConnected) return;
              const description = document.createElement("p");
              description.textContent = summarize(plan.datasets?.length ? "plugins.uninstall_data_scope" : "plugins.uninstall_scope", { instance });
              dialog.append(description);
              if (plan.datasets?.length) {
                const datasets = document.createElement("ul");
                for (const { id, retentionDays } of plan.datasets) {
                  const dataset = document.createElement("li");
                  dataset.textContent = summarize(retentionDays ? "plugins.dataset_retention" : "plugins.dataset_purge_now", {
                    id, days: String(retentionDays),
                  });
                  datasets.append(dataset);
                }
                dialog.append(datasets);
              }
              const confirm = document.createElement("button");
              const cancel = document.createElement("button");
              confirm.type = cancel.type = "button";
              confirm.textContent = t("plugins.confirm_uninstall");
              cancel.textContent = t("plugins.cancel_uninstall");
              cancel.onclick = () => { dialog.remove(); launch.focus(); };
              const operationId = crypto.randomUUID();
              confirm.onclick = async () => {
                confirm.disabled = cancel.disabled = true;
                try {
                  const response = await request(`${path}/operations`, signal, { ...plan, operationId });
                  const { request: receipt } = await response.json() as AdminPluginDataOperation;
                  if (signal.aborted) return;
                  dialog.remove();
                  item.remove();
                  status.textContent = summarize("plugins.uninstalled", { instance, operation: receipt.operationId });
                } catch (error) {
                  if (!signal.aborted) showError(error);
                  confirm.disabled = cancel.disabled = false;
                }
              };
              dialog.append(confirm, cancel);
              cancel.focus();
            } catch (error) {
              if (!signal.aborted && dialog.isConnected) showError(error);
            }
          };
          item.append(" ", launch);
        }
        list.append(item);
      }
    } catch (error) {
      if (!signal.aborted) showError(error);
    }
  }

  return { clear, load };
}
