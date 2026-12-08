import { Message } from 'discord.js';
import { ChatCompletionContentPartImage, ChatCompletionTool } from 'openai/resources/index.js';

export type ToolContext = {
  message: Message;
  authorId: string;
  guildId?: string;
};

/**
 * ツールの実行結果
 * tool メッセージには画像を載せられないため、画像は images で返し、呼び出し側が user メッセージとして LLM に渡す
 */
export type ToolResult = string | { content: string; images: ChatCompletionContentPartImage[] };

export type Tool = {
  definition: ChatCompletionTool;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
};
