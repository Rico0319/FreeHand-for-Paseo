import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createProvider } from "./server/provider.ts";
import { Questions } from "./server/questions.ts";

export default function contribute(server: PluginServerContext) {
  const questions = new Questions();
  questions.register(server);
  server.registerProvider(createProvider(questions));
  return () => {};
}
