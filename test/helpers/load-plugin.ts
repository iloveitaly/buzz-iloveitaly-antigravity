import type { PluginModule } from "@buzz/author";

export async function loadPlugin(): Promise<PluginModule> {
  const mod = (await import("../../plugin.js" as string)) as Partial<PluginModule>;
  return mod as PluginModule;
}
