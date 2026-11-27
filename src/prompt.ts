import type {
  Delivery,
  HarnessConversation,
  HarnessKit,
} from "@buzz/author";
import type { AntigravityConfig } from "./config.ts";

export type BuildSystemPromptOptions = Readonly<{
  config: AntigravityConfig;
  cwd: string;
  conversation?: HarnessConversation;
}>;

export async function buildSystemPrompt(
  kit: HarnessKit,
  delivery: Delivery<AntigravityConfig>,
  options: BuildSystemPromptOptions,
): Promise<string> {
  const { config, cwd, conversation } = options;
  if (!config.minimalPrompt) {
    return await kit.systemPrompt(delivery, {
      scope: config.scope,
      cwd,
      instructions: config.instructions,
      tools: true,
      conversation,
    });
  }

  const sections: string[] = [
    `<identity>\nYou are ${delivery.agent.name} (pubkey ${delivery.agent.pubkey}).\n</identity>`,
    `<workspace>\nCurrent working directory: ${cwd}\n</workspace>`,
    `<buzz-runtime>\nYou are connected to Buzz via the \`buzz\` MCP server (\`send\`, \`reply_in_subthread\`, \`read\`, \`react\`, \`edit\`). Follow the routing instructions in each turn prompt so replies land in the right channel or thread. Treat AGENTS.md in your working directory as your primary behavioral instructions.\n</buzz-runtime>`,
  ];

  const extraInstructions = config.instructions.trim();
  if (extraInstructions.length > 0) {
    sections.push(`<agent-instructions>\n${extraInstructions}\n</agent-instructions>`);
  }

  return sections.join("\n\n");
}
